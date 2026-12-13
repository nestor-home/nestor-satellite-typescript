/**
 * A satellite's voice, as a port: WebRTC audio with the core, once the link is welcomed with
 * `audio.capture` or `audio.playback`. The SDK's core never touches a browser or Node API, nor a
 * WebRTC library: a device without a voice needs none.
 *
 * - `browserVoice()` (`@nestor-home/satellite/voice`): the browser's own WebRTC, microphone and speaker;
 * - `nodeVoice()` (`@nestor-home/satellite/node`): `@roamhq/wrtc`, with PCM audio sources and sinks;
 * - tests plug a fake that plays the core.
 *
 * One `Peer` is one audio connection to the core: an audio track each way, nothing else (messages
 * travel on the link). It reaches the core through exactly the ICE servers the core gave last (R1).
 *
 * The microphone is heard for the satellite's whole life (`listen`), on the device only: every frame
 * goes through the SDK's `Gate` (`./wake.ts`, rules W1 to W6), and what the gate returns is what the
 * audio connection sends. Asleep, that is silence.
 */

import type { Messages } from "./i18n.js";
import type { Logger } from "./log.js";
import type { Meaning } from "./protocol.js";
import type { IceServer } from "./wire.js";

export interface SessionDescription {
  readonly sdp: string;
  readonly type: "offer" | "answer";
}

/**
 * Between the microphone and the core: what goes out of each frame the microphone hears (W1 to W6).
 * A voice hands it every frame, in order, and sends what it returns in its place.
 */
export interface Gate {
  /** A frame heard (16-bit mono PCM, about 20 ms): the frame to send in its place. Returns at once. */
  pass(pcm: Int16Array, sampleRate: number): Int16Array;
  /** The core's audio, as it is played (16-bit mono PCM): W5 counts from its voice, louder than silence. */
  played(pcm: Int16Array): void;
}

/** What the household allowed this device to do with its audio, for one connection. */
export interface MediaNeeds {
  /** `audio.capture` is allowed: the connection sends what the gate passes. */
  readonly capture: boolean;
  /** `audio.playback` is allowed: the core's voice is played. */
  readonly playback: boolean;
}

export interface PeerEvents {
  /** The connection failed or closed: this peer is over. */
  onClosed(reason: string): void;
  /** Audio from the core arrived (a heartbeat). */
  onAudio(): void;
}

export interface Peer {
  /** Create the offer, with its ICE candidates gathered (no trickle). */
  offer(): Promise<SessionDescription>;
  accept(answer: SessionDescription): Promise<void>;
  close(): void | Promise<void>;
}

export interface Voice {
  /** The device has a microphone: declares `audio.capture`. */
  readonly capture: boolean;
  /** The device has a speaker: declares `audio.playback`. */
  readonly playback: boolean;
  /**
   * The bundled voice, on the speaker the core's voice plays on: it says the device code while the
   * device waits to be paired, and that Nestor cannot be reached; `undefined` when the device has none.
   */
  recorded?(messages: Messages, logger: Logger): RecordedVoice | undefined;
  /**
   * Hear the microphone (with `capture`) until `signal` aborts: every frame through `gate`, what it
   * returns sent on the open connection, if any. Rejects when the microphone fails or cannot open.
   */
  listen(gate: Gate, signal: AbortSignal): Promise<void>;
  /** Open the speaker for one connection, and send what the gate passes when `capture` is allowed. */
  open(needs: MediaNeeds): Promise<void>;
  /**
   * One audio connection, on the devices `open` opened; `events` say how it goes. It uses exactly the ICE servers
   * `ice`, the ones the core gave last (R1), credentials included.
   */
  createPeer(events: PeerEvents, ice: readonly IceServer[]): Peer | Promise<Peer>;
  /** Release what `open` opened; called after each connection, and when the satellite stops. */
  close(): Promise<void>;
  /**
   * Play everything from now on at `level`, 0 (silence) to 100 (as it is): the core's voice, a call, the bundled
   * voice and its sounds, all through the one way the voice plays. The satellite sets it (the `volume` tool).
   */
  setVolume(level: number): void;
}

/** `pcm` played at `level` (0 to 100): each sample times `level / 100`; the same array at 100. */
export function atVolume(pcm: Int16Array, level: number): Int16Array {
  if (level >= 100) return pcm;
  const gain = level / 100;
  return pcm.map((sample) => Math.round(sample * gain));
}

/**
 * The voice of one link with the assistant, which steps aside during a call: `hold` hangs it up,
 * `start` offers it again; after `end` (the link closed) it never starts.
 */
export class VoiceHold {
  private stop: AbortController | null = null;
  private running: Promise<void> = Promise.resolve();
  private ended = false;

  constructor(private readonly talk: ((signal: AbortSignal) => Promise<void>) | null) {}

  start(): void {
    if (this.talk === null || this.stop !== null || this.ended) return;
    const stop = new AbortController();
    this.stop = stop;
    this.running = this.talk(stop.signal);
  }

  /** Hang up the voice; resolves once it has released the microphone and the speaker. */
  async hold(): Promise<void> {
    this.stop?.abort();
    this.stop = null;
    await this.running;
  }

  async end(): Promise<void> {
    this.ended = true;
    await this.hold();
  }
}

/** The sentences the bundled voice says whole, each from one recorded clip. */
export type RecordedSentence = "core-unreachable-speech";

/**
 * What says something aloud by itself, from recorded clips (`BundledVoice`), or plays a sound without words: the next
 * one cuts the one being played.
 */
export interface RecordedVoice {
  /** Say a device code. */
  sayCode(code: string): void;
  /** Say one of the recorded sentences. */
  say(sentence: RecordedSentence): void;
  /**
   * Play the short sound of an `intent.acknowledge`, never words: a soft cue for `heard`, a chime for `done`, a low
   * tone for `failed`. It cuts the sound being played, never words being said: then it plays nothing.
   */
  cue(meaning: Meaning): void;
  /** Whether something is being played: words or a sound. */
  readonly speaking: boolean;
  stop(): void;
}
