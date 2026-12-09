/**
 * The browser's own voice: `RTCPeerConnection`, the microphone through `getUserMedia`, the core's
 * voice through an `<audio>` element, the device code said with the bundled voice through Web Audio. Both play at
 * the satellite's volume: the element's `volume`, and the bundled voice's samples.
 *
 * The microphone is heard for the satellite's life, from `run`, and goes through the SDK's gate
 * (`../wake.ts`) in an `AudioWorklet`: its frames reach the gate, and what the gate returns (silence
 * while the device sleeps) is the track the audio connection sends. Browsers only open the
 * microphone in a secure context (`https:` or `http://localhost`), and only play sound after a user
 * gesture: start the satellite from a click.
 */

import {
  atVolume,
  type Gate,
  type MediaNeeds,
  type Peer,
  type PeerEvents,
  type RecordedVoice,
  type Voice,
} from "../audio.js";
import type { Messages } from "../i18n.js";
import { describe, type Logger, quietLogger } from "../log.js";
import { BundledVoice, type Speaker } from "./spoken.js";
import { type AudioBridge, W3cPeer, type W3cPeerConnectionConstructor, type W3cTrack } from "./w3c.js";

/** What this adapter needs of an `<audio>` element (an `HTMLAudioElement` fits). */
export interface AudioElementLike {
  srcObject: unknown;
  /** 0 to 1: the core's voice plays at the satellite's volume. */
  volume: number;
  play(): Promise<void>;
}

/** The part of Web Audio the microphone's gate runs on (`AudioContext` fits). */
interface GateContextLike {
  readonly sampleRate: number;
  readonly audioWorklet: { addModule(url: string): Promise<void> };
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaStreamSource(stream: unknown): AudioNodeLike;
  createMediaStreamDestination(): AudioNodeLike & { readonly stream: { getAudioTracks(): W3cTrack[] } };
}

interface AudioNodeLike {
  connect(destination: AudioNodeLike, output?: number, input?: number): unknown;
  disconnect(): void;
}

interface GateNodeLike extends AudioNodeLike {
  readonly port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage(message: unknown): void };
}

type GateNodeConstructor = new (
  context: GateContextLike,
  name: string,
  options: {
    numberOfInputs: number;
    numberOfOutputs: number;
    outputChannelCount: number[];
    processorOptions: { frame: number };
  },
) => GateNodeLike;

export interface BrowserVoiceOptions {
  /**
   * Constraints for `getUserMedia({audio})`; echo cancellation, noise suppression and gain control by
   * default. `false`: no microphone, so no `audio.capture`.
   */
  readonly microphone?: Readonly<Record<string, boolean | number | string>> | false;
  /** Where the core's voice plays (default: a detached `new Audio()`). `null`: no speaker, so no `audio.playback`. */
  readonly element?: AudioElementLike | null;
  /** Where the SDK says the device code itself (default: `webAudioSpeaker()`, `null` for none). */
  readonly speaker?: Speaker | null;
  /** STUN/TURN URLs, only needed beyond the local network. */
  readonly iceServers?: readonly string[];
  readonly logger?: Logger;
}

interface MediaGlobals {
  RTCPeerConnection?: W3cPeerConnectionConstructor;
  MediaStream?: new (tracks: W3cTrack[]) => unknown;
  Audio?: new () => AudioElementLike;
  AudioContext?: new () => GateContextLike;
  AudioWorkletNode?: GateNodeConstructor;
  navigator?: {
    mediaDevices?: {
      getUserMedia(constraints: { audio: unknown }): Promise<{ getAudioTracks(): W3cTrack[] }>;
    };
  };
}

const DEFAULT_MICROPHONE = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const GATE = "nestor-gate";

/**
 * The gate's audio thread: the microphone (input 0) and the core's voice as it plays (input 1) cut into
 * 20 ms frames of 16-bit PCM posted to the page (\`{heard}\`, \`{played}\`), and what the page posts back
 * played on the output (one frame of slack, silence when it runs dry, the oldest dropped past 200 ms).
 */
const WORKLET = `
class Framer {
  constructor(size, kind, port) {
    this.size = size;
    this.kind = kind;
    this.port = port;
    this.frame = new Int16Array(size);
    this.at = 0;
  }
  push(samples) {
    for (let i = 0; i < samples.length; i++) {
      this.frame[this.at++] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768)));
      if (this.at === this.size) {
        this.port.postMessage({ [this.kind]: this.frame }, [this.frame.buffer]); // handed over: a fresh one follows
        this.frame = new Int16Array(this.size);
        this.at = 0;
      }
    }
  }
}
class NestorGate extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { frame } = options.processorOptions;
    this.heard = new Framer(frame, "heard", this.port);
    this.played = new Framer(frame, "played", this.port);
    this.queue = [new Int16Array(frame)];
    this.offset = 0;
    this.limit = frame * 10;
    this.queued = frame;
    this.port.onmessage = (event) => {
      this.queue.push(event.data);
      this.queued += event.data.length;
      while (this.queued - this.offset > this.limit && this.queue.length > 1) {
        this.queued -= this.queue.shift().length;
        this.offset = 0;
      }
    };
  }
  process(inputs, outputs) {
    const heard = inputs[0][0];
    if (heard) this.heard.push(heard);
    const played = inputs[1] && inputs[1][0];
    if (played) this.played.push(played);
    const out = outputs[0][0];
    for (let i = 0; i < out.length; i++) {
      const first = this.queue[0];
      if (first === undefined) {
        out[i] = 0;
        continue;
      }
      out[i] = first[this.offset++] / 32768;
      if (this.offset === first.length) {
        this.queued -= this.queue.shift().length;
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("${GATE}", NestorGate);
`;

/** The page's microphone and speaker as the satellite's voice: `new Satellite({ voice: browserVoice(), … })`. */
export function browserVoice(options: BrowserVoiceOptions = {}): Voice {
  return new BrowserVoice(options);
}

/** The gate's Web Audio graph: the worklet, and the track it plays into, which the audio connection sends. */
interface GateGraph {
  readonly context: GateContextLike;
  readonly node: GateNodeLike;
  readonly track: W3cTrack;
}

class BrowserVoice implements Voice, AudioBridge {
  readonly capture: boolean;
  readonly playback: boolean;
  private readonly speaker: Speaker | undefined;
  private readonly logger: Logger;
  /** The browser's `RTCPeerConnection`, found by `open`. */
  private connection: W3cPeerConnectionConstructor | null = null;
  /** Built for the first that needs it (the microphone, or a connection that sends): silence until heard. */
  private graph: Promise<GateGraph> | null = null;
  /** Who needs the graph (the microphone, a connection that sends): it closes when nobody does. */
  private users = 0;
  private sending: GateGraph | null = null;
  private element: AudioElementLike | null = null;
  private playing = false;
  /** What everything plays at, 0 to 100. */
  private level = 100;

  constructor(private readonly options: BrowserVoiceOptions) {
    this.logger = options.logger ?? quietLogger;
    this.capture = options.microphone !== false;
    this.playback = options.element !== null;
    this.speaker = (options.speaker === undefined ? webAudioSpeaker() : options.speaker) ?? undefined;
  }

  recorded(messages: Messages, logger: Logger): RecordedVoice | undefined {
    const speaker = this.speaker;
    if (!this.playback || speaker === undefined) return undefined;
    const atLevel: Speaker = {
      sampleRate: speaker.sampleRate,
      load: (path) => speaker.load(path),
      write: (pcm) => speaker.write(atVolume(pcm, this.level)),
      flush: () => speaker.flush?.(),
    };
    return new BundledVoice(atLevel, messages, { logger });
  }

  setVolume(level: number): void {
    this.level = level;
    if (this.element !== null) this.element.volume = level / 100;
  }

  async listen(gate: Gate, signal: AbortSignal): Promise<void> {
    const devices = globals().navigator?.mediaDevices;
    if (devices === undefined || this.options.microphone === false) {
      throw new Error("this page cannot open a microphone (it needs https or localhost)");
    }
    let stream: { getAudioTracks(): (W3cTrack & { onended?: (() => void) | null })[] };
    try {
      stream = await devices.getUserMedia({ audio: this.options.microphone ?? DEFAULT_MICROPHONE });
    } catch (error) {
      throw new Error(`the microphone did not open: ${describe(error)}`);
    }
    const microphone = stream.getAudioTracks()[0];
    if (microphone === undefined) throw new Error("the microphone gave no audio track");
    let source: AudioNodeLike | null = null;
    let graph: GateGraph | null = null;
    let stopped = () => {};
    try {
      graph = await this.acquire();
      const { context, node } = graph;
      node.port.onmessage = ({ data }) => {
        const { heard, played } = data as { heard?: Int16Array; played?: Int16Array };
        if (heard !== undefined) node.port.postMessage(gate.pass(heard, context.sampleRate));
        else if (played !== undefined) gate.played(played);
      };
      source = context.createMediaStreamSource(stream);
      source.connect(node, 0, 0);
      await new Promise<void>((resolve, reject) => {
        stopped = () => resolve();
        signal.addEventListener("abort", stopped, { once: true });
        microphone.onended = () => reject(new Error("the microphone stopped"));
        if (signal.aborted) resolve();
      });
    } finally {
      signal.removeEventListener("abort", stopped); // the signal outlives this microphone
      microphone.onended = null;
      source?.disconnect();
      microphone.stop();
      if (graph !== null) {
        graph.node.port.onmessage = null;
        await this.release();
      }
    }
  }

  async open(needs: MediaNeeds): Promise<void> {
    const media = globals();
    if (media.RTCPeerConnection === undefined) throw new Error("this browser has no WebRTC (RTCPeerConnection)");
    this.connection = media.RTCPeerConnection;
    this.playing = needs.playback && this.playback;
    if (this.playing) this.element = this.options.element ?? (media.Audio ? new media.Audio() : null);
    if (this.element !== null) this.element.volume = this.level / 100;
    // What the gate passes: silence until the microphone is heard.
    if (needs.capture && this.capture) this.sending = await this.acquire();
  }

  createPeer(events: PeerEvents): Peer {
    if (this.connection === null) throw new Error("open the voice before creating a peer");
    return new W3cPeer(this.connection, { audio: this }, events, this.options.iceServers ?? [], this.logger);
  }

  async close(): Promise<void> {
    const sending = this.sending;
    this.sending = null;
    this.playing = false;
    if (this.element !== null) this.element.srcObject = null;
    if (sending !== null) await this.release();
  }

  outgoing(): W3cTrack | null {
    return this.sending?.track ?? null;
  }

  incoming(event: { track: W3cTrack; streams: readonly unknown[] }, onAudio: () => void): () => void {
    onAudio();
    const element = this.element;
    if (!this.playing || element === null) return () => {};
    const Stream = globals().MediaStream;
    const stream = event.streams[0] ?? (Stream ? new Stream([event.track]) : null);
    element.srcObject = stream;
    element.play().catch((error: unknown) => {
      this.logger.warn(`the core's voice cannot play yet (start the satellite from a click): ${describe(error)}`);
    });
    // W5: the gate hears the core's voice as it plays.
    let level: AudioNodeLike | null = null;
    const graph = this.sending;
    if (graph !== null && stream !== null) {
      level = graph.context.createMediaStreamSource(stream);
      level.connect(graph.node, 0, 1);
    }
    return () => {
      level?.disconnect();
      if (element.srcObject !== null) element.srcObject = null;
    };
  }

  /** The gate's graph, built for the first that needs it; each `acquire` that resolves is `release`d once. */
  private async acquire(): Promise<GateGraph> {
    this.users += 1;
    this.graph ??= build().catch((error: unknown) => {
      this.graph = null;
      throw error;
    });
    try {
      return await this.graph;
    } catch (error) {
      this.users -= 1;
      throw error;
    }
  }

  /** Close Web Audio once neither the microphone nor a connection needs it. */
  private async release(): Promise<void> {
    this.users -= 1;
    const graph = this.graph;
    if (graph === null || this.users > 0) return;
    this.graph = null;
    await (await graph).context.close().catch(() => {});
  }
}

async function build(): Promise<GateGraph> {
  const { AudioContext: Context, AudioWorkletNode: Node } = globals();
  if (Context === undefined || Node === undefined) throw new Error("this browser has no Web Audio worklets");
  const context = new Context();
  try {
    const module = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    try {
      await context.audioWorklet.addModule(module);
    } finally {
      URL.revokeObjectURL(module);
    }
    const node = new Node(context, GATE, {
      numberOfInputs: 2,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { frame: Math.round(context.sampleRate / 50) }, // 20 ms
    });
    const destination = context.createMediaStreamDestination();
    node.connect(destination);
    const track = destination.stream.getAudioTracks()[0];
    if (track === undefined) throw new Error("Web Audio gave no track to send");
    await context.resume();
    return { context, node, track };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

function globals(): MediaGlobals {
  return globalThis as unknown as MediaGlobals;
}

/** What `browserSpeech` needs of the Web Speech API (`window.speechSynthesis` fits). */
export interface SpeechSynthesisLike {
  speak(utterance: unknown): void;
  cancel(): void;
}

interface SpeechGlobals {
  speechSynthesis?: SpeechSynthesisLike;
  SpeechSynthesisUtterance?: new (text: string) => { lang: string };
}

/**
 * The browser's voice (Web Speech API) as a pairing output: `pairing: { speak: browserSpeech({ lang }) }`
 * declares `device_code.speech`. `undefined` when this browser cannot speak, so nothing is declared.
 * `lang` should match the satellite's `locale`.
 */
export function browserSpeech(options: { readonly lang?: string } = {}): ((text: string) => void) | undefined {
  const { speechSynthesis, SpeechSynthesisUtterance: Utterance } = globalThis as SpeechGlobals;
  if (speechSynthesis === undefined || Utterance === undefined) return undefined;
  return (text) => {
    const utterance = new Utterance(text);
    if (options.lang !== undefined) utterance.lang = options.lang;
    speechSynthesis.cancel(); // the latest sentence replaces the one still being said
    speechSynthesis.speak(utterance);
  };
}

/** What `webAudioSpeaker` needs of Web Audio (`AudioContext` fits). */
export interface AudioContextLike {
  readonly currentTime: number;
  readonly destination: unknown;
  resume(): Promise<void>;
  createBuffer(
    channels: number,
    length: number,
    sampleRate: number,
  ): { copyToChannel(source: Float32Array<ArrayBuffer>, channel: number): void; readonly duration: number };
  createBufferSource(): {
    buffer: unknown;
    connect(destination: unknown): unknown;
    start(when: number): void;
    stop(): void;
    onended: (() => void) | null;
  };
}

/**
 * A file of the bundled voice, in the package next to this module. Written so bundlers find the files:
 * Vite turns each template into the list of what it matches, one folder level per placeholder.
 */
function voiceUrl(path: string): URL {
  const [folder, file] = path.split("/");
  return file === undefined
    ? new URL(`../../voice/${path}`, import.meta.url)
    : new URL(`../../voice/${folder}/${file}`, import.meta.url);
}

/**
 * The page's speaker through Web Audio, with the bundled voice fetched from the package: the device
 * code sounds the same as on any other satellite, offline. `undefined` when the browser has no Web
 * Audio. Browsers only play sound after a user gesture: start the satellite from a click.
 */
export function webAudioSpeaker(
  options: { readonly context?: () => AudioContextLike; readonly load?: (path: string) => Promise<Uint8Array> } = {},
): Speaker | undefined {
  const Context = (globalThis as { AudioContext?: new () => AudioContextLike }).AudioContext;
  const create = options.context ?? (Context === undefined ? undefined : () => new Context());
  if (create === undefined) return undefined;
  const load =
    options.load ??
    (async (path: string) => {
      const response = await fetch(voiceUrl(path));
      if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    });
  let context: AudioContextLike | null = null;
  let next = 0;
  const playing = new Set<ReturnType<AudioContextLike["createBufferSource"]>>();
  const sampleRate = 16_000; // the clips' own rate: Web Audio resamples to the device's
  return {
    sampleRate,
    load,
    write(pcm) {
      if (context === null) {
        context = create();
        void context.resume().catch(() => {});
      }
      const buffer = context.createBuffer(1, pcm.length, sampleRate);
      const floats = new Float32Array(pcm.length);
      for (let i = 0; i < pcm.length; i++) floats[i] = (pcm[i] ?? 0) / 32768;
      buffer.copyToChannel(floats, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      next = Math.max(next, context.currentTime);
      source.start(next);
      next += buffer.duration;
      playing.add(source);
      source.onended = () => playing.delete(source);
    },
    flush() {
      for (const source of playing) source.stop();
      playing.clear();
      next = 0;
    },
  };
}
