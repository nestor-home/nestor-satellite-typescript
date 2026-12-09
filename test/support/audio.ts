/** An in-process voice whose audio connections the fake core answers: each answer is an `AudioSession`. */

import type {
  Gate,
  IceServer,
  Logger,
  MediaNeeds,
  Messages,
  Peer,
  PeerEvents,
  SessionDescription,
  Voice,
} from "../../src/index.js";
import { BundledVoice, type Speaker } from "../../src/voice/index.js";
import type { Answerer } from "./core.js";

/** The core's side of one audio connection. */
export class AudioSession {
  constructor(
    readonly deviceId: string,
    readonly peer: FakePeer,
  ) {}

  /** Audio from the core arrives. */
  audio(): void {
    this.peer.events.onAudio();
  }

  /** The core's voice plays on the device, louder than silence (W5). */
  speak(): void {
    this.peer.events.onAudio();
    this.peer.voice?.gate?.played(new Int16Array(320).fill(3000));
  }

  /** The connection fails. */
  drop(): void {
    this.peer.events.onClosed("dropped");
  }
}

export class FakePeer implements Peer {
  readonly id = `peer-${Math.random().toString(16).slice(2)}`;
  accepted = false;
  closed = false;

  constructor(
    readonly events: PeerEvents,
    /** The ICE servers it was created with. */
    readonly ice: readonly IceServer[],
    readonly voice: FakeVoice | null = null,
  ) {}

  async offer(): Promise<SessionDescription> {
    return { sdp: this.id, type: "offer" };
  }

  async accept(answer: SessionDescription): Promise<void> {
    if (answer.sdp !== `answer:${this.id}`) throw new Error("not my answer");
    this.accepted = true;
  }

  close(): void {
    this.closed = true;
  }
}

export interface FakeVoiceOptions {
  readonly capture?: boolean;
  readonly playback?: boolean;
  /** The device's speaker, which says the device code. */
  readonly speaker?: Speaker;
}

export class FakeVoice implements Voice, Answerer<AudioSession> {
  readonly capture: boolean;
  readonly playback: boolean;
  readonly peers: FakePeer[] = [];
  /** What each `open` was asked for. */
  readonly opened: MediaNeeds[] = [];
  closed = 0;
  /** The next opens fail. */
  openFailures = 0;
  /** The next times the microphone is asked to open, it is refused. */
  listenFailures = 0;
  /** How many times the microphone was asked to open. */
  listened = 0;
  /** The gate the microphone is heard through, while it is open. */
  gate: Gate | null = null;
  /** What went out of each frame heard, while a connection sent it. */
  readonly sent: Int16Array[] = [];
  private sending = false;
  private stopListening: (() => void) | null = null;
  private readonly speaker: Speaker | undefined;

  constructor(options: FakeVoiceOptions = {}) {
    this.capture = options.capture ?? true;
    this.playback = options.playback ?? true;
    this.speaker = options.speaker;
  }

  recorded(messages: Messages, logger: Logger): BundledVoice | undefined {
    return this.speaker === undefined ? undefined : new BundledVoice(this.speaker, messages, { logger });
  }

  async listen(gate: Gate, signal: AbortSignal): Promise<void> {
    this.listened += 1;
    if (this.listenFailures > 0) {
      this.listenFailures -= 1;
      throw new Error("NotAllowedError: the microphone was refused");
    }
    this.gate = gate;
    try {
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        this.stopListening = () => reject(new Error("the microphone was unplugged"));
      });
    } finally {
      this.gate = null;
      this.stopListening = null;
    }
  }

  /** The microphone hears `pcm` (16 kHz): what goes out of it, when a connection sends it. */
  hear(pcm: Int16Array): Int16Array | null {
    if (this.gate === null) throw new Error("the microphone is not open");
    const out = this.gate.pass(pcm, 16_000);
    if (!this.sending) return null;
    this.sent.push(out);
    return out;
  }

  /** The microphone fails. */
  unplug(): void {
    this.stopListening?.();
  }

  async open(needs: MediaNeeds): Promise<void> {
    this.opened.push(needs);
    if (this.openFailures > 0) {
      this.openFailures -= 1;
      throw new Error("the speaker did not open");
    }
    this.sending = needs.capture;
  }

  async close(): Promise<void> {
    this.closed += 1;
    this.sending = false;
  }

  /** What the satellite asked it to play at. */
  level = 100;

  setVolume(level: number): void {
    this.level = level;
  }

  createPeer(events: PeerEvents, ice: readonly IceServer[]): Peer {
    const peer = new FakePeer(events, ice, this);
    this.peers.push(peer);
    return peer;
  }

  /** The core answers an offer: an audio session starts on that peer. */
  answer(sdp: string, deviceId: string): AudioSession | null {
    const peer = this.peers.find((p) => p.id === sdp);
    return peer === undefined ? null : new AudioSession(deviceId, peer);
  }
}
