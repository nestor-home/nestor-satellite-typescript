/**
 * The voice of a Node satellite: WebRTC through `@roamhq/wrtc` (libwebrtc, the browsers' own stack),
 * the standard `RTCPeerConnection` with Opus, jitter buffer and RTCP done natively, plus its
 * non-standard `RTCAudioSource`/`RTCAudioSink` to exchange PCM with an `AudioSource`/`AudioSink`.
 *
 * `@roamhq/wrtc` is an optional peer dependency, loaded only for an audio connection. The microphone
 * (the source) is heard for the satellite's life, every frame through the SDK's gate (`../wake.ts`):
 * what the gate passes (silence while the device sleeps) is what a connection sends. The speaker (the
 * sink) also says the device code while pairing, that Nestor cannot be reached, and plays the acknowledgement's
 * chime: while a connection plays the core's audio, the bundled voice is laid over its frames as they arrive, so
 * the sink only ever has one writer. Everything reaches the sink at the satellite's volume.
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
import { BundledVoice, resample } from "../voice/spoken.js";
import { type AudioBridge, W3cPeer, type W3cPeerConnectionConstructor, type W3cTrack } from "../voice/w3c.js";
import { type AudioSink, type AudioSource, DiscardSink, SilenceSource } from "./audio.js";
import { sinkSpeaker } from "./voice.js";

/** 10 ms of audio, what `RTCAudioSource.onData` takes. */
export interface RTCAudioData {
  readonly samples: Int16Array;
  readonly sampleRate: number;
  readonly bitsPerSample?: number;
  readonly channelCount?: number;
  readonly numberOfFrames?: number;
}

/** The part of `@roamhq/wrtc` this adapter uses. */
export interface WrtcModule {
  readonly RTCPeerConnection: W3cPeerConnectionConstructor;
  readonly nonstandard: {
    readonly RTCAudioSource: new () => { createTrack(): W3cTrack; onData(data: RTCAudioData): void };
    readonly RTCAudioSink: new (track: W3cTrack) => { ondata: ((data: RTCAudioData) => void) | null; stop(): void };
  };
}

export interface NodeVoiceOptions {
  /** The microphone: declares `audio.capture` (`SilenceSource` for a silent one). */
  readonly source?: AudioSource;
  /**
   * The speaker: declares `audio.playback`. It also says the device code with the bundled voice
   * (unless it is a `DiscardSink`).
   */
  readonly sink?: AudioSink;
  /** The WebRTC library (default: `import("@roamhq/wrtc")`). */
  readonly wrtc?: WrtcModule | (() => Promise<WrtcModule>);
  /** STUN/TURN URLs, only needed beyond the local network. */
  readonly iceServers?: readonly string[];
  readonly logger?: Logger;
}

const WRTC = "@roamhq/wrtc";

/** This machine's audio as the satellite's voice: `new Satellite({ voice: nodeVoice({ source, sink }), … })`. */
export function nodeVoice(options: NodeVoiceOptions = {}): Voice {
  return new NodeVoice(options);
}

export async function loadWrtc(): Promise<WrtcModule> {
  try {
    const loaded = (await import(WRTC)) as { default?: WrtcModule } & Partial<WrtcModule>;
    return (loaded.default ?? loaded) as WrtcModule;
  } catch (error) {
    throw new Error(
      `a Node satellite needs the optional peer dependency ${WRTC} (\`pnpm add ${WRTC}\`): ${describe(error)}`,
    );
  }
}

class NodeVoice implements Voice, AudioBridge {
  readonly capture: boolean;
  readonly playback: boolean;
  private readonly logger: Logger;
  private wrtc: WrtcModule | null = null;
  /** The gate the microphone is heard through, while it is. */
  private gate: Gate | null = null;
  /** Where what the gate passes goes, while a connection sends it. */
  private outbound: Outbound | null = null;
  private sinkStarted: Promise<void> | null = null;
  /** The bundled voice, which plays on the sink too: a connection that ends does not cut it off. */
  private bundled: BundledVoice | null = null;
  /** What the bundled voice still has to play over the core's frames, while a connection plays them. */
  private overlay: Overlay | null = null;
  private playing = false;
  private track: W3cTrack | null = null;
  private pumping: Promise<void> | null = null;
  /** Ends the connection `open` made: its pump, and no other. */
  private sending: AbortController | null = null;
  /** Why the audio to the core stopped, if it did: the connection is over. */
  private failure: string | null = null;
  /** Ends the connection's peer, once created. */
  private failed: ((reason: string) => void) | null = null;
  /** What the sink plays at, 0 to 100. */
  private level = 100;

  constructor(private readonly options: NodeVoiceOptions) {
    this.logger = options.logger ?? quietLogger;
    this.capture = options.source !== undefined;
    this.playback = options.sink !== undefined;
  }

  recorded(messages: Messages, logger: Logger): RecordedVoice | undefined {
    const { sink } = this.options;
    if (sink === undefined || sink instanceof DiscardSink) return undefined;
    // The clips load before anything is written: the player starts while they do.
    const speaker = sinkSpeaker(sink);
    const load = async (path: string) => {
      await this.startSink();
      return speaker.load(path);
    };
    const write = (pcm: Int16Array) => (this.overlay === null ? this.play(sink, pcm) : this.overlay.add(pcm));
    const flush = () => this.overlay?.clear();
    this.bundled = new BundledVoice({ ...speaker, load, write, flush }, messages, { logger });
    return this.bundled;
  }

  setVolume(level: number): void {
    this.level = level;
  }

  /** The one way to the sink: at the volume. */
  private play(sink: AudioSink, pcm: Int16Array): void {
    sink.write(atVolume(pcm, this.level));
  }

  async listen(gate: Gate, signal: AbortSignal): Promise<void> {
    const source = this.options.source;
    if (source === undefined) throw new Error("this voice has no microphone");
    await source.start?.();
    this.gate = gate;
    this.outbound?.hearing(true);
    try {
      while (!signal.aborted) {
        const pcm = await untilAborted(source.read(), signal);
        if (pcm === null) break;
        const out = gate.pass(pcm, source.sampleRate); // heard on the device, a connection or not
        this.outbound?.push(out);
      }
    } finally {
      this.gate = null;
      this.outbound?.hearing(false);
      await source.close?.();
    }
  }

  async open(needs: MediaNeeds): Promise<void> {
    const rate = this.options.source?.sampleRate;
    if (rate !== undefined && rate % 100 !== 0) throw new Error(`a sample rate of ${rate} Hz has no whole 10 ms frame`);
    const { wrtc = loadWrtc } = this.options;
    this.wrtc = typeof wrtc === "function" ? await wrtc() : wrtc;
    this.playing = needs.playback && this.playback;
    if (this.playing) await this.startSink();
    const microphone = needs.capture ? this.options.source : undefined;
    // What the gate passes; silence when the microphone is not allowed, or not heard.
    this.outbound = microphone === undefined ? null : new Outbound(microphone.sampleRate, this.gate !== null);
    const source: AudioSource = this.outbound ?? new SilenceSource();
    const rtc = new this.wrtc.nonstandard.RTCAudioSource();
    this.track = rtc.createTrack();
    const sending = new AbortController();
    this.sending = sending;
    this.failure = null;
    this.pumping = pump(source, rtc, () => !sending.signal.aborted).catch((error: unknown) => {
      if (sending.signal.aborted) return;
      this.failure = `the audio to the core stopped: ${describe(error)}`;
      this.failed?.(this.failure); // the satellite says so, and connects again
    });
  }

  createPeer(events: PeerEvents): Peer {
    if (this.wrtc === null) throw new Error("open the voice before creating a peer");
    if (this.failure !== null) throw new Error(this.failure);
    this.failed = events.onClosed;
    return new W3cPeer(
      this.wrtc.RTCPeerConnection,
      { audio: this },
      events,
      this.options.iceServers ?? [],
      this.logger,
    );
  }

  async close(): Promise<void> {
    this.sending?.abort();
    this.sending = null;
    this.failed = null;
    this.track?.stop();
    this.track = null;
    this.outbound?.end();
    this.outbound = null;
    await this.pumping;
    this.pumping = null;
    if (this.sinkStarted !== null && !this.bundled?.speaking) {
      this.sinkStarted = null;
      await this.options.sink?.close?.();
    }
  }

  private startSink(): Promise<void> {
    const sink = this.options.sink;
    if (sink === undefined) return Promise.resolve();
    this.sinkStarted ??= Promise.resolve(sink.start?.()).catch((error: unknown) => {
      this.sinkStarted = null;
      throw error;
    });
    return this.sinkStarted;
  }

  outgoing(): W3cTrack | null {
    return this.track;
  }

  incoming(event: { track: W3cTrack }, onAudio: () => void): () => void {
    if (this.wrtc === null) return () => {};
    const receiver = new this.wrtc.nonstandard.RTCAudioSink(event.track);
    const sink = this.playing ? (this.options.sink ?? null) : null;
    // The core's frames keep coming (silence between its words): the bundled voice rides on them.
    const overlay = sink === null ? null : new Overlay();
    this.overlay = overlay;
    receiver.ondata = (data) => {
      onAudio();
      if (sink === null || overlay === null) return;
      const pcm = toMono(data, sink.sampleRate);
      this.gate?.played(pcm); // W5: the core's voice, not the chime
      this.play(sink, overlay.over(pcm));
    };
    return () => {
      receiver.ondata = null;
      receiver.stop();
      if (this.overlay !== overlay) return;
      this.overlay = null;
      for (const rest of overlay?.drain() ?? []) if (sink !== null) this.play(sink, rest); // what is left, straight to the sink
    };
  }
}

/** Audio laid over a stream's frames, as they come: added to them, sample by sample, and clipped. */
class Overlay {
  private readonly queue: Int16Array[] = [];

  add(pcm: Int16Array): void {
    this.queue.push(pcm);
  }

  /** `frame` with as much of the queued audio as it holds laid over it. */
  over(frame: Int16Array): Int16Array {
    if (this.queue.length === 0) return frame;
    const mixed = new Int16Array(frame);
    let at = 0;
    while (at < mixed.length) {
      const next = this.queue[0];
      if (next === undefined) break;
      const taken = Math.min(next.length, mixed.length - at);
      for (let i = 0; i < taken; i++) {
        mixed[at + i] = Math.max(-32768, Math.min(32767, (mixed[at + i] ?? 0) + (next[i] ?? 0)));
      }
      at += taken;
      if (taken === next.length) this.queue.shift();
      else this.queue[0] = next.subarray(taken);
    }
    return mixed;
  }

  clear(): void {
    this.queue.length = 0;
  }

  /** What is still queued, emptied. */
  drain(): Int16Array[] {
    return this.queue.splice(0);
  }
}

/**
 * What the gate passes, to a connection: in order, as the microphone delivers it, the oldest dropped past a
 * second waiting; silence in real time while the microphone is not heard (it failed, or is not open yet).
 */
class Outbound implements AudioSource {
  private readonly queue: Int16Array[] = [];
  private queued = 0;
  private waiting: (() => void) | null = null;
  private ended = false;
  private readonly silence: SilenceSource;

  constructor(
    readonly sampleRate: number,
    private heard: boolean,
  ) {
    this.silence = new SilenceSource(sampleRate);
  }

  /** The microphone is heard, or stopped being. */
  hearing(heard: boolean): void {
    this.heard = heard;
    this.wake();
  }

  push(pcm: Int16Array): void {
    this.queue.push(pcm);
    this.queued += pcm.length;
    while (this.queued > this.sampleRate && this.queue.length > 1) {
      this.queued -= this.queue.shift()?.length ?? 0;
    }
    this.wake();
  }

  /** The next frame; once ended, nothing more (an empty frame, at once). */
  async read(): Promise<Int16Array> {
    while (this.queue.length === 0 && !this.ended) {
      if (!this.heard) return this.silence.read();
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
      });
    }
    const pcm = this.queue.shift() ?? new Int16Array(0);
    this.queued -= pcm.length;
    return pcm;
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.();
  }
}

/** `pending`'s value, or `null` once `signal` aborts first; nothing stays attached to the signal after. */
function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    pending.catch(() => {}); // abandoned: its failure is not the caller's
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const aborted = () => {
      pending.catch(() => {});
      resolve(null);
    };
    signal.addEventListener("abort", aborted, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

/** Feeds the source to WebRTC in 10 ms frames, paced in real time (a source may answer at once). */
async function pump(
  source: AudioSource,
  rtc: { onData(data: RTCAudioData): void },
  open: () => boolean,
): Promise<void> {
  const rate = source.sampleRate;
  const frame = rate / 100;
  const started = performance.now();
  let sent = 0;
  let pending: Int16Array = new Int16Array(0);
  while (open()) {
    const chunk = await source.read();
    if (!open()) return;
    pending = concat(pending, chunk);
    while (pending.length >= frame) {
      const ahead = started + (sent / rate) * 1000 - performance.now();
      if (ahead > 0) await new Promise((resolve) => setTimeout(resolve, ahead));
      if (!open()) return;
      rtc.onData({ samples: pending.slice(0, frame), sampleRate: rate, bitsPerSample: 16, channelCount: 1 });
      pending = pending.subarray(frame);
      sent += frame;
    }
  }
}

function concat(a: Int16Array, b: Int16Array): Int16Array {
  if (a.length === 0) return b;
  const joined = new Int16Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);
  return joined;
}

/** Down-mixed to mono and resampled (linearly) to the sink's rate. */
export function toMono(data: RTCAudioData, rate: number): Int16Array {
  const channels = data.channelCount ?? 1;
  const frames = data.samples.length / channels;
  let mono: Int16Array;
  if (channels === 1) {
    mono = data.samples;
  } else {
    mono = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += data.samples[i * channels + c] ?? 0;
      mono[i] = Math.round(sum / channels);
    }
  }
  return resample(mono, data.sampleRate, rate);
}
