/**
 * Waking, rules W1 to W6 of `nestor.satellite/1`: the microphone goes to the core only between a trigger and the end
 * the core decides, whatever the driver does. `WakeGate` stands between the microphone and the audio connection:
 * the voice hands it every frame the microphone hears (`pass`) and sends what it returns in its place.
 *
 * - W1. Asleep, only silence goes out. The microphone still feeds the device's own detection (its `WakeWord`, its
 *   `VoiceActivity`); what it heard lives in a short ring in memory, never sent nor written.
 * - W2. It wakes on its word (`by: word`) or on `wake()` (a button, a touch, its program); with neither, never.
 * - W3. On waking it sends `observation.wake` and its microphone at once, never waiting for the core: woken by its word,
 *   first the word whole (what it heard for the engine's `spanMs`, `wakeSpanMs`: where a word ends cannot be told from when it is
 *   detected, so the word is sent and the core takes it off the start of what it hears), skipping its silent frames
 *   until the stream is back to real time (down to the voice activity's own delay, `ONSET_MS`).
 * - W4. Awake until `intent.sleep`, `cancel()` (`observation.wake.cancelled`), or the loss of the link or of the
 *   audio. Its word said again while awake changes nothing.
 * - W5. `intent.listen` wakes it only if it played the core's voice in the last 3 s: it confirms with
 *   `observation.wake` (`by: listen`) and sends its microphone at once; otherwise it sends nothing (the ack only).
 * - W6. Asleep, with a `VoiceActivity`, it reports when people speak in the room (`observation.speech.activity`).
 * - W7. A device with a `WakeWord` listens for the household's word as the core last gave it (`welcome.wake`,
 *   `intent.wake_word`), with the model trained for it when there is one and the engine can load it, by keywords
 *   otherwise, and says how in `observation.wake_word` (`./satellite.ts` applies it).
 *
 * Woken while Nestor cannot be reached, the device says so itself (`unreachable`) and stays asleep. During a call a
 * person opened, the microphone goes whole to the call and nothing is listened to for waking.
 *
 * This module touches no platform API: a voice (`browserVoice`, `nodeVoice`) carries the frames.
 */

import type { Gate } from "./audio.js";
import type { Messages } from "./i18n.js";
import { describe, type Logger } from "./log.js";
import { AUDIO_CAPTURE, SPEECH_ACTIVITY } from "./protocol.js";
import { type SatelliteMessage, speechActivity, type WakeIntent, wake, wakeCancelled } from "./wire.js";

/** W5: how recently the core's voice must have been played for `intent.listen` to open the microphone. */
export const LISTEN_AFTER_MS = 3000;
/** Awake, what waits to be sent at most (the oldest is dropped). */
const BACKLOG_MS = 5000;
/** W6: speech this long before saying people speak, and silence this long before saying they stopped. */
const SPEECH_ON_MS = 200;
const SPEECH_OFF_MS = 1000;
/** What a voice activity may take to tell speech began (Silero: 60 ms): never skipped before speech. */
const ONSET_MS = 100;
/** A frame of the core's voice louder than this (of 32767) is its voice, not silence. */
const VOICED_PEAK = 256;

/** What the microphone goes to: the audio connection with the assistant, or a call a person opened. */
export type MicrophoneUser = "assistant" | "call";

/** A word heard on the device. */
export interface Detection {
  /** As people say it, e.g. "Hey Jarvis": 1 to 64 characters. */
  readonly word: string;
  /** How sure, from 0 to 1. */
  readonly score: number;
}

/** A dedicated model of the household's word, fetched from the core and its SHA-256 checked. */
export interface WakeModelFile {
  /** What kind of model it is, as the core declared it (`livekit-v2`, `openwakeword`, a custom one). */
  readonly format: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

/** What to listen for (W7): the household's word, its variants, how easily it wakes, and its model when used. */
export interface WakeWordRequest {
  /** As people say it: 1 to 64 characters. */
  readonly word: string;
  /** Other spellings that should wake it too, each 1 to 64 characters. */
  readonly variants: readonly string[];
  /** From 0 to 1: higher wakes more easily (fewer misses, more false wakes). */
  readonly sensitivity: number;
  /** A checked file of a format the engine lists in `formats`; absent: listen by keywords. */
  readonly model?: WakeModelFile;
}

/** How long a spotter takes to tell the word once it ends, by kind of engine (measured, with some margin). */
export const KEYWORDS_DELAY_MS = 500;
export const TRAINED_DELAY_MS = 350;
/** A slow speaker's time for a letter: "Hey Jarvis" took 0.82 s for 9 letters, "Richie" 0.51 to 0.63 s for 6. */
const LETTER_MS = 130;

/**
 * How far before its detection the word of `request` may begin, the same in every Nestor SDK: the engine's `delayMs`
 * plus 130 ms a letter of its longest spelling (word or variant; only letters are said). A little long is fine: the
 * core takes off what was said before the word.
 */
export function wakeSpanMs(request: Pick<WakeWordRequest, "word" | "variants">, delayMs: number): number {
  const letters = Math.max(...[request.word, ...request.variants].map((said) => said.match(/\p{L}/gu)?.length ?? 0));
  return delayMs + LETTER_MS * letters;
}

/**
 * Listens for the household's word in the microphone's frames, on the device. In Node, `keywordWakeWord()`
 * (`@nestor-home/satellite/keywords`) spots any word with sherpa-onnx; `wakeWords()` adds engines for dedicated
 * models by format; elsewhere, plug an engine that runs where the satellite runs.
 */
export interface WakeWord {
  /** How far before its detection the word it listens for may begin (`wakeSpanMs`): that much audio is sent first (W3). 0 by default. */
  readonly spanMs?: number;
  /** The formats of dedicated models it can load; none by default: it listens by keywords only. */
  readonly formats?: readonly string[];
  /** Listen for `request` from now on (W7). Resolves with how it listens; rejects when it cannot, and listens as before. */
  listen(request: WakeWordRequest): Promise<"keywords" | "model">;
  /** The next frame of the microphone (16-bit mono PCM, about 20 ms); the word if it just ended. Returns at once. */
  hear(pcm: Int16Array, sampleRate: number): Detection | null;
  /** Forget what was heard: the device woke, fell asleep or opened its microphone again. */
  reset?(): void;
}

/** The engines a satellite listens with: one by keywords, and one per format of dedicated model. */
export interface WakeEngines {
  /** Any word and its variants, spelled (`keywordWakeWord()` in Node). */
  readonly keywords?: WakeWord;
  /** The engine that loads each format of dedicated model, e.g. `{ "livekit-v2": myEngine }`. */
  readonly models?: Readonly<Record<string, WakeWord>>;
}

/**
 * The registry of wake word engines by format, as one `WakeWord`: a request with a model goes to the engine of its
 * format, any other to the keywords engine, and the frames to the engine that listens now. A new format of model
 * needs one more engine here, nothing in the protocol nor the core.
 *
 *     new Satellite({ wakeWord: wakeWords({ keywords: keywordWakeWord(), models: { "livekit-v2": livekit } }), … })
 */
export function wakeWords(engines: WakeEngines): WakeWord {
  return new WakeWordRegistry(engines);
}

class WakeWordRegistry implements WakeWord {
  readonly formats: readonly string[];
  private active: WakeWord | null = null;

  constructor(private readonly engines: WakeEngines) {
    this.formats = Object.keys(engines.models ?? {});
  }

  get spanMs(): number {
    return this.active?.spanMs ?? 0;
  }

  async listen(request: WakeWordRequest): Promise<"keywords" | "model"> {
    const { model } = request;
    const { keywords, models = {} } = this.engines;
    const engine =
      model === undefined ? keywords : Object.hasOwn(models, model.format) ? models[model.format] : undefined;
    if (engine === undefined) {
      throw new Error(model === undefined ? "no keywords engine" : `no engine for ${model.format} models`);
    }
    const how = await engine.listen(request);
    if (this.active !== engine) this.active?.reset?.();
    this.active = engine;
    return how;
  }

  hear(pcm: Int16Array, sampleRate: number): Detection | null {
    return this.active?.hear(pcm, sampleRate) ?? null;
  }

  reset(): void {
    this.active?.reset?.();
  }
}

/** Tells speech from silence in the microphone's frames, on the device: declares `audio.speech_activity`. */
export interface VoiceActivity {
  /** Whether someone speaks in this frame (16-bit mono PCM). Returns at once. */
  speech(pcm: Int16Array, sampleRate: number): boolean;
  /** Forget what was heard (as `WakeWord.reset`). */
  reset?(): void;
}

export interface WakeGateOptions {
  readonly word?: WakeWord | undefined;
  readonly vad?: VoiceActivity | undefined;
  /** Sends a message that needs `capability`: `false` when it cannot go (no link, not allowed). */
  readonly send: (capability: string, message: SatelliteMessage) => boolean;
  /** It woke (`true`) or fell asleep; returns at once. */
  readonly changed: (awake: boolean) => void;
  /** Woken without a core to send to; returns at once. */
  readonly unreachable: () => void;
  readonly messages: Messages;
  readonly logger: Logger;
  /** Milliseconds, for W5; `performance.now` by default. */
  readonly now?: () => number;
}

interface Heard {
  readonly pcm: Int16Array;
  /** `null`: no voice activity to tell. */
  speech: boolean | null;
}

/** Frames, bounded by how many samples they hold. */
class Frames {
  readonly items: Heard[] = [];
  samples = 0;
  private limit = 0;

  bound(limit: number): void {
    this.limit = limit;
    this.trim();
  }

  /** Add a frame; speech heard now began a little earlier than the voice activity could tell (its onset). */
  keep(frame: Heard, onset: number): void {
    if (frame.speech === true) {
      let before = 0;
      for (let i = this.items.length - 1; i >= 0 && before < onset; i--) {
        const earlier = this.items[i] as Heard;
        earlier.speech = true;
        before += earlier.pcm.length;
      }
    }
    this.items.push(frame);
    this.samples += frame.pcm.length;
    this.trim();
  }

  shift(): Heard | undefined {
    const first = this.items.shift();
    if (first !== undefined) this.samples -= first.pcm.length;
    return first;
  }

  clear(): void {
    this.items.length = 0;
    this.samples = 0;
  }

  private trim(): void {
    while (this.samples > this.limit && this.items.length > 0) this.shift();
  }
}

export class WakeGate implements Gate {
  /** Its microphone goes to the core; asleep otherwise. */
  awake = false;
  private readonly word: WakeWord | undefined;
  private readonly vad: VoiceActivity | undefined;
  private readonly now: () => number;
  /** The rate of the frames heard, once the first came. */
  private rate = 0;
  /** `ONSET_MS` at that rate, in samples. */
  private onset = 0;
  /** What goes out instead of the room: never written to, shared by every frame of its length. */
  private silence = new Int16Array(0);
  /** What was heard since a word may have begun (W1). */
  private readonly ring = new Frames();
  /** Awake, heard and not yet sent. */
  private readonly pending = new Frames();
  /** The microphone is heard: frames came since it opened. */
  hearing = false;
  /** Who the microphone goes to, if anyone: the gate's passes to the assistant, or the whole of it to a call. */
  private user: MicrophoneUser | null = null;
  private playedAt: number | null = null;
  /** W6: what was said of the room, and for how many samples the room differs from it. */
  private speaking = false;
  private streak = 0;

  constructor(private readonly options: WakeGateOptions) {
    this.word = options.word;
    this.vad = options.vad;
    this.now = options.now ?? (() => performance.now());
  }

  /** Whether a wake reaches the core: the microphone heard, an audio connection to send it on. */
  get open(): boolean {
    return this.hearing && this.user === "assistant";
  }

  pass(pcm: Int16Array, sampleRate: number): Int16Array {
    if (sampleRate !== this.rate) this.tune(sampleRate);
    this.hearing = true;
    if (this.user === "call") return pcm; // the call has the microphone: nothing is listened to for waking
    const vad = this.vad;
    const speech = vad === undefined ? null : this.detect("vad", () => vad.speech(pcm, sampleRate));
    const heard: Heard = { pcm, speech };
    if (this.awake) {
      this.pending.keep(heard, this.onset);
      // Behind real time: silence is skipped, down to what the voice activity has not told yet (W3).
      while (
        this.pending.items.length > 1 &&
        this.pending.samples > this.onset &&
        this.pending.items[0]?.speech === false
      ) {
        this.pending.shift();
      }
      return this.pending.shift()?.pcm ?? this.silent(pcm.length);
    }
    if (this.word !== undefined) {
      // only a word sends what came before it, as long as the word it listens for now
      this.ring.bound(this.samples(this.word.spanMs ?? 0));
      this.ring.keep(heard, this.onset);
    }
    if (speech !== null) this.activity(speech, pcm.length);
    const word = this.word;
    const said =
      word === undefined
        ? null
        : this.detect("word", () => {
            const found = word.hear(pcm, sampleRate);
            return found === null ? null : wake("word", found.word, found.score);
          });
    if (said !== null) this.rise(said, [...this.ring.items]);
    // Woken by this very frame, the backlog starts with the word: still silence now.
    return this.silent(pcm.length); // W1
  }

  played(pcm: Int16Array): void {
    for (const sample of pcm) {
      if (sample > VOICED_PEAK || sample < -VOICED_PEAK) {
        this.playedAt = this.now();
        return;
      }
    }
  }

  /** The microphone stopped (it failed, or the satellite stopped): asleep, nobody heard speaking any more. */
  deaf(): void {
    this.hearing = false;
    this.sleep();
    if (this.speaking) this.options.send(SPEECH_ACTIVITY, speechActivity(false));
    this.speaking = false;
    this.streak = 0;
    this.forget();
  }

  /**
   * The microphone goes to `user` from now on, or to nobody (`null`). Asleep unless it still goes to the
   * assistant: the end of its audio connection ends the wake (W4).
   */
  use(user: MicrophoneUser | null): void {
    const calls = user === "call" || this.user === "call";
    if (user !== "assistant") this.sleep();
    this.user = user;
    if (calls) {
      this.playedAt = null; // a call's voice is a person's, not the core's (W5)
      this.forget(); // nothing heard before or during the call carries over to the next wake
    }
  }

  /** A manual action (W2): whether it is awake now. */
  wake(): boolean {
    return this.awake || this.rise(wake("manual"), []);
  }

  /** A person cut it off while awake (W4): whether it was. The core's last words no longer open it (W5). */
  cancel(): boolean {
    if (!this.awake) return false;
    this.playedAt = null;
    this.options.send(AUDIO_CAPTURE, wakeCancelled());
    this.set(false);
    return true;
  }

  /** `intent.sleep` (W4); already asleep, nothing changes. */
  sleep(): void {
    this.set(false);
  }

  /**
   * `intent.sleep`, or `intent.listen` (W5): it wakes only if it is asleep and just played the core's voice, and
   * confirms with `observation.wake` (`by: listen`).
   */
  handle(intent: WakeIntent): void {
    if (intent.type === "intent.sleep") {
      this.sleep();
      return;
    }
    if (
      !this.awake &&
      this.open &&
      this.playedAt !== null &&
      this.now() - this.playedAt <= LISTEN_AFTER_MS &&
      this.options.send(AUDIO_CAPTURE, wake("listen"))
    ) {
      this.set(true);
    }
  }

  /** What a driver's detector made of a frame; one that fails (or says something off-contract) is logged and heard as nothing. */
  private detect<T>(detector: "word" | "vad", run: () => T): T | null {
    try {
      return run();
    } catch (error) {
      this.options.logger.warn(this.options.messages.format("detector-failed", { detector, error: describe(error) }));
      return null;
    }
  }

  /** Asleep, a trigger (W2). */
  private rise(message: SatelliteMessage, backlog: Heard[]): boolean {
    if (this.user === "call") {
      this.options.logger.warn(this.options.messages.format("wake-in-call"));
      return false;
    }
    if (!this.hearing) {
      this.options.logger.warn(this.options.messages.format("wake-no-microphone"));
      return false;
    }
    if (this.user !== "assistant" || !this.options.send(AUDIO_CAPTURE, message)) {
      this.forget(); // heard once: the word starts over
      this.options.unreachable(); // nobody to wake for: the device says so, and sleeps on
      return false;
    }
    this.set(true);
    for (const frame of backlog) this.pending.keep(frame, 0);
    return true;
  }

  /** W6: what the room does, said once it lasts. */
  private activity(speech: boolean, length: number): void {
    if (speech === this.speaking) {
      this.streak = 0;
      return;
    }
    this.streak += length;
    if (this.streak >= this.samples(speech ? SPEECH_ON_MS : SPEECH_OFF_MS)) {
      this.speaking = speech;
      this.streak = 0;
      this.options.send(SPEECH_ACTIVITY, speechActivity(speech));
    }
  }

  private set(awake: boolean): void {
    if (awake === this.awake) return;
    this.awake = awake;
    this.forget();
    this.options.changed(awake);
  }

  /** Nothing heard before carries over to what comes next: the ring, the backlog, the detectors' state. */
  private forget(): void {
    this.ring.clear();
    this.pending.clear();
    this.word?.reset?.();
    this.vad?.reset?.();
  }

  private silent(length: number): Int16Array {
    if (this.silence.length !== length) this.silence = new Int16Array(length);
    return this.silence;
  }

  /** The bounds follow the microphone's rate. */
  private tune(rate: number): void {
    this.rate = rate;
    this.onset = this.samples(ONSET_MS);
    this.pending.bound(this.samples(BACKLOG_MS));
  }

  private samples(ms: number): number {
    return Math.round((this.rate * ms) / 1000);
  }
}
