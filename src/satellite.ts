/**
 * A satellite's life: pair once, then hold its link to the core, reconnecting when it drops.
 *
 *     const satellite = new Satellite({ core: "http://nestor.local:8471", manifest, tokens, text, voice, body });
 *     await satellite.run(signal); // until the signal aborts
 *
 * Pairing (`./pairing.ts`) uses the enrollment code it was configured with, else presents its device
 * code on the outputs it was given (`pairing.display`, `pairing.speak`) and in its log. A device with
 * a voice that has a speaker and no screen says its code with the bundled voice. While it waits, a
 * `pairing.scanner` reads enrollment codes from QR codes. The manifest's `pairing_methods` follow
 * from all this: `enrollment.provisioning` always, the others when the device can.
 *
 * The link is a WebSocket (`./link.ts`): `hello` with the manifest and the token, `welcome` back, then
 * intents (acknowledged), the assistant's words, typed text and observations. A refused token (4401)
 * is forgotten and the device pairs again; a link replaced by a newer one (4409) stops the satellite;
 * any other end reconnects, waiting longer each time.
 *
 * The capabilities follow from what the driver provides: a `text.display` callback declares
 * `text.display`, `text.input` declares `text.input`, a `voice` declares `audio.capture` and
 * `audio.playback` as it can. Only once welcomed with audio allowed does the voice open the
 * microphone and offer WebRTC (`POST /satellites/{device_id}/audio`); pairing and the link never wait
 * for it, and failed audio is offered again while the link is up.
 *
 * The voice is offered only when the welcome says the core talks with the device (`voice`); without,
 * its microphone and speaker only serve calls.
 *
 * Every new WebRTC connection (the voice, a session) reaches the core through exactly the ICE servers the core gave
 * last, credentials included: `welcome.ice`, then each `intent.ice` (R1). After new servers, the voice's connection is
 * made again with them once the device is asleep and nothing occupies it; a media session keeps its own.
 *
 * A voice with a microphone is heard for the satellite's whole life, on the device: it goes to the
 * core only while the device is awake (`./wake.ts`, rules W1 to W6), from its `wakeWord` or `wake()`
 * (a button, a touch) until the core puts it to sleep, or `cancel()`; otherwise silence. Woken while
 * Nestor cannot be reached, a device with a speaker says so with the bundled voice. A `vad` declares
 * `audio.speech_activity`: asleep, the device says when people speak, sending no sound.
 *
 * The household has one wake word, given in `welcome.wake` and again in `intent.wake_word` when it changes (W7):
 * the satellite hands it to its `wakeWord` engine, with the model trained for it when the engine can load one
 * (fetched from `GET /satellites/{device_id}/wake-model/{sha256}` and its SHA-256 checked), and says how it
 * listens in `observation.wake_word` (`none` without an engine). The `word` option is listened for until then.
 *
 * `tools` declare `device.tools`: the assistant can call them in the conversations held through the device, and the
 * satellite answers each call (`./tools.ts`). Whatever occupies the device (awake, a call, a live view, a still
 * picture, a tool call) is told to the body as one set (`Body.engaged`); each wake starts at a `glance` and
 * `intent.attention` turns it to `conversation` (`Body.attention`); `intent.acknowledge` goes to the body with
 * its meaning and, with a speaker, plays the bundled voice's sound for each meaning in `cues` (by default all: a soft
 * cue when heard, a chime when done, a low tone when it failed). A device with a speaker also offers the SDK's own `volume` tool
 * (`./volume.ts`): the level the assistant or the application (`setVolume`) sets is kept in the `TokenStore`.
 *
 * An `updater` declares `device.update`: once welcomed with it allowed, the satellite says where its
 * software stands and installs the newer version it found when a person asks (`./update.ts`).
 *
 * A `camera` declares `video.capture`, `onMedia` declares `media.indicator`: a person can watch
 * through the camera, and call through a voice that has a microphone and a speaker, in sessions
 * the core opens on the link (`./media.ts`, rules M1 to M6).
 */

import { deepCompareStrict } from "@cfworker/json-schema";
import {
  type MediaNeeds,
  type Peer,
  type RecordedVoice,
  type SessionDescription,
  type Voice,
  VoiceHold,
} from "./audio.js";
import { type Body, callBody } from "./body.js";
import { readEnrollment } from "./codes.js";
import { Dispatcher, type TextDisplay } from "./dispatch.js";
import { Engagement, type Use } from "./engaged.js";
import { Messages } from "./i18n.js";
import { LINK_CLOSE, linkUrl, OPEN, platformWebSocket, type WebSocketConstructor } from "./link.js";
import { describe, type Logger, quietLogger } from "./log.js";
import type { Camera, MediaIndicator, MediaSessions } from "./media.js";
import { type EnrollOutcome, type Fetch, HttpError, Pairing, PairingError, type PairingOutputs } from "./pairing.js";
import {
  ACKNOWLEDGE,
  type Attention,
  AUDIO_CAPTURE,
  AUDIO_PLAYBACK,
  capability,
  type EnrollmentMethod,
  EXPRESSION,
  IDENTIFY,
  Manifest,
  MEANINGS,
  MEDIA_INDICATOR,
  type Meaning,
  PAIRING_METHODS,
  type PairingMethod,
  PERSON_DETECTION,
  ProtocolError,
  SPEECH_ACTIVITY,
  TEXT_DISPLAY,
  TEXT_INPUT,
  TOOLS,
  UPDATE,
  VIDEO_CAPTURE,
} from "./protocol.js";
import { Backoff, sleep } from "./time.js";
import type { TokenStore } from "./tokens.js";
import { DeviceTools, type Tool } from "./tools.js";
import { SoftwareUpdates, UPDATE_CHECK_MS, type Updater } from "./update.js";
import { VOLUME_TOOL, Volume } from "./volume.js";
import { type VoiceActivity, WakeGate, type WakeModelFile, type WakeWord } from "./wake.js";
import {
  DEFAULT_WAKE_SENSITIVITY,
  hello,
  type MediaIntent,
  parseAnswer,
  personDetected,
  type SatelliteMessage,
  textInput,
  type WakeEngine,
  type WakeModel,
  type WakeSetting,
  type Welcome,
  wakeWord,
} from "./wire.js";

/** How the engine listens for the household's word; `retry`: something failed that may work next time. */
interface Listening {
  readonly setting: WakeSetting;
  readonly engine: WakeEngine;
  readonly error: string | null;
  readonly retry: boolean;
}

function sameSetting(a: WakeSetting, b: WakeSetting): boolean {
  return (
    a.word === b.word &&
    a.sensitivity === b.sensitivity &&
    a.variants.length === b.variants.length &&
    a.variants.every((variant, i) => variant === b.variants[i]) &&
    (a.model?.sha256 ?? null) === (b.model?.sha256 ?? null)
  );
}

/** An observation the device did not declare, or the household did not allow. */
export class CapabilityNotAllowed extends ProtocolError {
  override name = "CapabilityNotAllowed";
}

/** A newer link of this device replaced this one (closed with 4409): the other one is current. */
export class LinkReplaced extends Error {
  override name = "LinkReplaced";
}

/** The core does not know this token any more: pair again. */
class Refused extends Error {}

/**
 * Reads QR codes with the device's camera (`cameraQrScanner` in `@nestor-home/satellite/qr`):
 * declares `enrollment.qr`. The satellite runs it only while it waits to be paired.
 */
export interface QrScanner {
  /** Open the camera and call `found` with the text of each QR code seen, until `signal` aborts. Rejects when the camera cannot open. */
  scan(found: (text: string) => void, signal: AbortSignal): Promise<void>;
}

/** How this device pairs. Every field is optional: a device with none logs its device code. */
export interface PairingSetup extends Omit<PairingOutputs, "voice"> {
  /**
   * An enrollment code (`K7QF-2M9X`) or a pairing URI (`nestor+http://…/?code=…`) a person gave the
   * device: sent with the first request, so it pairs with no code to type.
   */
  readonly enrollment?: string | undefined;
  /** How `enrollment` reached the device; `enrollment.provisioning` (configuration) by default. */
  readonly method?: EnrollmentMethod;
  /**
   * The ways a person can hand the device an enrollment code while it waits, through `enroll`: typed
   * on it (`enrollment.input`). Declared in the manifest. A scanned one (`enrollment.qr`) needs a
   * camera that reads QR codes: give a `scanner`.
   */
  readonly accepts?: readonly "enrollment.input"[];
  /** The camera that reads pairing URIs from QR codes while the device waits: declares `enrollment.qr`. */
  readonly scanner?: QrScanner | undefined;
  /**
   * Say the device code with the bundled voice, on the speaker the core's voice plays on (needs a
   * `voice` with a speaker). By default, when the device has a speaker and no `display`; never when
   * `speak` is given.
   */
  readonly voice?: boolean;
  /** Delay between polls while waiting for a proof (about a second). */
  readonly pollMs?: number;
}

/** How the device talks with the assistant in writing. */
export interface TextSetup {
  /** Shows the assistant's words, in order; `final` marks the last message of a turn. Declares `text.display`. */
  readonly display?: TextDisplay | undefined;
  /** A person can type to the assistant on the device, through `sendText`. Declares `text.input`. */
  readonly input?: boolean;
}

export interface SatelliteOptions {
  /** The core's device server, e.g. `http://nestor.local:8471`. */
  readonly core: string;
  /**
   * What the device is and can do. Its `pairing_methods` are set from `pairing`, its `text.*`,
   * `audio.*`, `video.capture` and `media.indicator` capabilities from what is given.
   */
  readonly manifest: Manifest;
  readonly tokens: TokenStore;
  readonly body?: Body;
  readonly pairing?: PairingSetup;
  /** Writing: the assistant's words shown, text typed. */
  readonly text?: TextSetup;
  /**
   * Talking aloud: `browserVoice()` (`@nestor-home/satellite/voice`) or `nodeVoice()` (`/node`).
   * With a microphone and a speaker, people can also call through the device.
   */
  readonly voice?: Voice;
  /**
   * Listens for the household's word on the device, in the voice's microphone: woken by it, the device
   * sends its microphone to the core. In Node, `keywordWakeWord()` (`@nestor-home/satellite/keywords`).
   */
  readonly wakeWord?: WakeWord;
  /**
   * What the `wakeWord` engine listens for until the core gives the household's word (before pairing, or with no
   * core): a word, its variants (none by default) and its sensitivity (0.5 by default).
   */
  readonly listenFor?: {
    readonly word: string;
    readonly variants?: readonly string[];
    readonly sensitivity?: number;
  };
  /**
   * Tells speech from silence on the device, in the voice's microphone: declares
   * `audio.speech_activity` (asleep, it says when people speak, sending no sound), and lets the
   * stream catch up after the word.
   */
  readonly vad?: VoiceActivity;
  /**
   * Films in the sessions a person opens, and takes still pictures: `browserCamera()`
   * (`@nestor-home/satellite/video`). Declares `video.capture`.
   */
  readonly camera?: Camera;
  /**
   * Shows that something is filmed or heard (a light, a screen): `true` before a session is offered,
   * `false` once nothing is. Returns at once. Declares `media.indicator`.
   */
  readonly onMedia?: MediaIndicator;
  /**
   * Finds and installs newer versions of the software the manifest names, at its own source:
   * declares `device.update`.
   */
  readonly updater?: Updater;
  /**
   * What the device can do for the assistant beyond talking (move, show, measure): offered to the model in the
   * conversations held through the device. Declares `device.tools`, at most 20 with the SDK's own `volume`,
   * offered by a device with a speaker: an application's tool cannot take that name.
   */
  readonly tools?: readonly Tool[];
  /**
   * The meanings of `intent.acknowledge` a speaker plays a short sound for: all by default. Leave `heard` out for a
   * device that stays silent while the assistant works. The body hears every meaning all the same.
   */
  readonly cues?: readonly Meaning[];
  /** The language of what the device says to people (`fr`, `en-GB`…); by default the platform's. */
  readonly locale?: string | readonly string[];
  /** First and longest delay between attempts (link and audio). */
  readonly backoffMs?: readonly [number, number];
  /** A link not welcomed within this delay is closed and tried again. */
  readonly welcomeTimeoutMs?: number;
  readonly fetch?: Fetch;
  /** The link's WebSocket; the platform's by default (browsers, Node 22 and later). */
  readonly webSocket?: WebSocketConstructor;
  readonly logger?: Logger;
}

/** The capabilities what the driver provides stands for, and what each needs. */
/** Why a voice connection ends to be made again through the core's new ICE servers (R1). */
const RENEW = "new ICE servers";

const PROVIDED = [
  [TEXT_INPUT, "text.input: true"],
  [TEXT_DISPLAY, "a text.display callback"],
  [AUDIO_CAPTURE, "a voice with a microphone"],
  [AUDIO_PLAYBACK, "a voice with a speaker"],
  [SPEECH_ACTIVITY, "a vad"],
  [UPDATE, "an updater"],
  [VIDEO_CAPTURE, "a camera"],
  [MEDIA_INDICATOR, "an onMedia callback"],
  [TOOLS, "tools, or a voice with a speaker (the volume)"],
  [ACKNOWLEDGE, `a voice with a speaker (its sounds) or ${EXPRESSION} (a gesture)`],
] as const;

/** What a driver gives a satellite, from which its capabilities follow. */
export type Provided = Pick<
  SatelliteOptions,
  "text" | "voice" | "wakeWord" | "vad" | "updater" | "camera" | "onMedia" | "tools"
>;

/**
 * The manifest with the `text.*`, `audio.*`, `device.update`, `video.capture`, `media.indicator` and
 * `device.tools` capabilities the driver provides, and its tools (the SDK's `volume` with a speaker); one it does
 * not is refused.
 */
export function providedCapabilities(manifest: Manifest, given: Provided = {}): Manifest {
  const { text = {}, voice, tools: own = [] } = given;
  if (own.some((tool) => tool.name === VOLUME_TOOL.name)) {
    throw new ProtocolError(`the tool ${VOLUME_TOOL.name} is the SDK's own: name yours otherwise`);
  }
  const tools = [...own, ...(voice?.playback === true ? [VOLUME_TOOL] : [])];
  for (const declared of manifest.tools) {
    const handled = tools.find((tool) => tool.name === declared.name);
    if (handled === undefined) throw new ProtocolError(`the tool ${declared.name} is declared: it needs a handler`);
    const { name, description, parameters, risk } = handled;
    if (!deepCompareStrict({ name, description, parameters, risk }, { ...declared })) {
      throw new ProtocolError(`the tool ${declared.name} is declared otherwise than the one given`);
    }
  }
  const listeners = [
    ["a wake word", given.wakeWord],
    ["a vad", given.vad],
  ] as const;
  for (const [name, listener] of listeners) {
    if (listener !== undefined && voice?.capture !== true) {
      throw new ProtocolError(`${name} listens to the microphone: give a voice with one`);
    }
  }
  const has: Record<(typeof PROVIDED)[number][0], boolean> = {
    [TEXT_INPUT]: text.input === true,
    [TEXT_DISPLAY]: text.display !== undefined,
    [AUDIO_CAPTURE]: voice?.capture === true,
    [AUDIO_PLAYBACK]: voice?.playback === true,
    [SPEECH_ACTIVITY]: given.vad !== undefined,
    [UPDATE]: given.updater !== undefined,
    [VIDEO_CAPTURE]: given.camera !== undefined,
    [MEDIA_INDICATOR]: given.onMedia !== undefined,
    [TOOLS]: tools.length > 0,
    // The SDK handles it whenever it can show it: a sound on a speaker, or a body that expresses.
    [ACKNOWLEDGE]: voice?.playback === true || manifest.has(EXPRESSION),
  };
  const added = [];
  for (const [name, needs] of PROVIDED) {
    if (manifest.has(name) && !has[name]) throw new ProtocolError(`${name} is declared: it needs ${needs}`);
    if (has[name] && !manifest.has(name)) added.push(capability(name));
  }
  if (added.length === 0 && tools.length === 0) return manifest;
  return new Manifest(manifest.device, [...manifest.capabilities, ...added], {
    software: manifest.software,
    pairingMethods: manifest.pairingMethods,
    tools,
  });
}

/** The pairing methods a driver supports, from what it provides; `voiced`: the bundled voice says the code. */
export function pairingMethods(setup: PairingSetup = {}, voiced = false): PairingMethod[] {
  const accepts: readonly string[] = setup.accepts ?? [];
  if (accepts.some((method) => method !== "enrollment.input")) {
    throw new ProtocolError("pairing.accepts takes enrollment.input; a scanned code needs pairing.scanner");
  }
  const provided = new Set<PairingMethod>(["enrollment.provisioning", ...(setup.accepts ?? [])]);
  if (setup.display) provided.add("device_code.display");
  if (setup.speak || voiced) provided.add("device_code.speech");
  if (setup.scanner) provided.add("enrollment.qr");
  return PAIRING_METHODS.filter((method) => provided.has(method));
}

export class Satellite {
  readonly core: string;
  /** The manifest sent: the one given, with the capabilities and pairing methods the driver provides. */
  readonly manifest: Manifest;
  readonly messages: Messages;
  /** The last welcome: what the household allowed this device to do. */
  welcome: Welcome | null = null;
  /** Links opened since `run` started. */
  connections = 0;
  /** Audio connections answered since `run` started. */
  audioConnections = 0;

  private readonly options: SatelliteOptions;
  private readonly body: Body;
  private readonly logger: Logger;
  private readonly http: Fetch;
  private readonly pairing: Pairing;
  private readonly backoff: readonly [number, number];
  private readonly updates: SoftwareUpdates | null;
  /** Between the microphone and the core, for a voice with one. */
  private readonly gate: WakeGate | null;
  /** The bundled voice, on a voice with a speaker. */
  private readonly recorded: RecordedVoice | undefined;
  /** What occupies the device, told to the body. */
  private readonly engagement: Engagement;
  /** Awake to the assistant, how far it turns to the person; `null` asleep. */
  private attention: Attention | null = null;
  /** The device's tools; it answers calls even when it offers none. */
  private readonly tools: DeviceTools;
  /** The level the device plays at, on a voice with a speaker. */
  private readonly sound: Volume | null;
  /** Sends on the welcomed link; `null` while there is none. */
  private sender: ((message: SatelliteMessage) => boolean) | null = null;
  private running = false;
  private paired = false;
  /** The household's word, applied one setting after the other. */
  private wakeWords: Promise<void> = Promise.resolve();
  /** What the engine listens for now, and how; `null` before the first word. */
  private listening: Listening | null = null;

  constructor(options: SatelliteOptions) {
    this.options = options;
    this.core = options.core.replace(/\/+$/, "");
    const setup = options.pairing ?? {};
    this.body = options.body ?? {};
    this.logger = options.logger ?? quietLogger;
    this.http = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.backoff = options.backoffMs ?? [500, 30_000];
    this.messages = new Messages(options.locale);
    const manifest = providedCapabilities(options.manifest, options);
    this.updates = options.updater ? new SoftwareUpdates(options.updater, this.messages, this.logger) : null;
    this.recorded = options.voice?.playback ? options.voice.recorded?.(this.messages, this.logger) : undefined;
    this.engagement = new Engagement((uses) => this.call(() => this.body.engaged?.(uses)));
    const { engagement } = this;
    const voice = options.voice;
    this.sound = voice?.playback
      ? new Volume({
          store: options.tokens,
          core: this.core,
          device: manifest.device.id,
          apply: (level) => voice.setVolume(level),
          messages: this.messages,
          logger: this.logger,
        })
      : null;
    this.tools = new DeviceTools({
      tools: [...(options.tools ?? []), ...(this.sound === null ? [] : [this.sound.tool()])],
      engagement,
      messages: this.messages,
      logger: this.logger,
    });
    this.gate = options.voice?.capture
      ? new WakeGate({
          word: options.wakeWord,
          vad: options.vad,
          send: (capability, message) => this.offer(capability, message),
          changed: (awake) => this.voice(awake),
          unreachable: () => this.unreachable(),
          messages: this.messages,
          logger: this.logger,
        })
      : null;
    const spoken = this.codeVoice(setup);
    this.manifest = manifest.withPairingMethods(pairingMethods(setup, spoken !== undefined));
    const identify = this.body.identify?.bind(this.body);
    if (this.manifest.has(IDENTIFY) && identify === undefined) {
      throw new ProtocolError(`${IDENTIFY} is declared but the body has no identify()`);
    }
    if (identify !== undefined && !this.manifest.has(IDENTIFY)) {
      this.logger.warn(`the body can identify the device: declare ${IDENTIFY} so that the core asks it to`);
    }
    this.pairing = new Pairing({
      core: this.core,
      manifest: this.manifest,
      outputs: { display: setup.display, speak: setup.speak, voice: spoken },
      identify: this.manifest.has(IDENTIFY) ? identify : undefined,
      enrollment: setup.enrollment,
      messages: this.messages,
      store: options.tokens,
      fetch: this.http,
      logger: this.logger,
      ...(setup.method === undefined ? {} : { method: setup.method }),
      ...(setup.pollMs === undefined ? {} : { pollMs: setup.pollMs }),
    });
  }

  /** The bundled voice, when it says the device code: a speaker, and neither `speak` nor (by default) a screen. */
  private codeVoice(setup: PairingSetup): RecordedVoice | undefined {
    const wanted = setup.speak === undefined && (setup.voice ?? setup.display === undefined);
    const spoken = wanted ? this.recorded : undefined;
    if (setup.voice === true && spoken === undefined) {
      throw new ProtocolError("pairing.voice needs a voice with a speaker");
    }
    return spoken;
  }

  /** Whether the satellite waits for a person to pair it (its device code was presented). */
  get pending(): boolean {
    return this.pairing.pending;
  }

  /**
   * Hand in an enrollment code or a pairing URI a person typed (`enrollment.input`, declared in
   * `pairing.accepts`) or scanned (`enrollment.qr`). While the satellite waits to be paired, it is
   * sent at once; before `run`, with the first request. Resolves with what the core made of it.
   */
  enroll(text: string, method: EnrollmentMethod = "enrollment.input"): Promise<EnrollOutcome> {
    if (!this.manifest.pairingMethods.includes(method)) {
      const how = method === "enrollment.qr" ? "give a pairing.scanner" : "list it in pairing.accepts";
      throw new ProtocolError(`${method} is not declared: ${how}`);
    }
    if (this.paired && !this.pairing.running) {
      this.logger.info(this.messages.format("enrollment-not-pending"));
      return Promise.resolve({ status: "not_pending" });
    }
    return this.pairing.enroll(text, method);
  }

  /**
   * The level the device plays at, 0 (silence) to 100 (as it is): the one kept for it once `run` started. `null`
   * without a speaker.
   */
  get volume(): number | null {
    return this.sound?.level ?? null;
  }

  /**
   * Play at `level` from now on (rounded, kept between 0 and 100), as the assistant's `volume` tool does: for a
   * hardware button, a slider. Kept beside the token. Resolves with the level now.
   */
  setVolume(level: number): Promise<number> {
    if (this.sound === null) throw new CapabilityNotAllowed("the volume needs a voice with a speaker");
    return this.sound.set(level);
  }

  /** Whether the link is up and welcomed. */
  get connected(): boolean {
    return this.sender !== null && this.welcome !== null;
  }

  /**
   * Run until `signal` aborts: pair when needed, hold the link, and reconnect with a growing delay.
   * Rejects with a `PairingError` when the core will never pair the device (another protocol
   * version), and with `LinkReplaced` when a newer link of this device took over.
   */
  async run(signal?: AbortSignal): Promise<void> {
    if (this.running) throw new Error("this satellite is already running");
    this.running = true;
    await this.sound?.load(); // before anything plays
    const hearing = new AbortController();
    const heard = this.gate === null ? Promise.resolve() : this.hear(this.gate, hearing.signal);
    const own = this.options.listenFor;
    if (own !== undefined && this.listening === null) {
      const { word, variants = [], sensitivity = DEFAULT_WAKE_SENSITIVITY } = own;
      this.applyWakeWord({ word, variants, sensitivity }, null);
    }
    try {
      const backoff = new Backoff(this.backoff);
      while (!signal?.aborted) {
        let welcomed = false;
        try {
          const closed = await this.linkOnce(await this.token(signal), signal);
          welcomed = closed.welcomed;
          if (signal?.aborted) break;
          if (closed.code === LINK_CLOSE.tokenRefused) {
            this.logger.warn(this.messages.format("token-refused"));
            this.paired = false;
            await this.options.tokens.forget();
            continue;
          }
          if (closed.code === LINK_CLOSE.replaced) throw new LinkReplaced(this.messages.format("link-replaced"));
          const why = `closed with ${closed.code}${closed.reason ? `: ${closed.reason}` : ""}`;
          if (closed.code === LINK_CLOSE.stopping) this.logger.info(`link ${why}, reconnecting`);
          else this.logger.warn(this.messages.format("link-failed", { error: why }));
        } catch (error) {
          if (signal?.aborted) break;
          if (error instanceof PairingError || error instanceof LinkReplaced) throw error;
          this.logger.warn(this.messages.format("link-failed", { error: describe(error) }));
        }
        if (welcomed) backoff.reset();
        else backoff.grow();
        if (!(await backoff.wait(signal))) break;
      }
    } finally {
      this.running = false;
      hearing.abort();
      await heard;
      this.recorded?.stop();
      await this.options.voice
        ?.close()
        .catch((error: unknown) => this.logger.debug(`closing the voice: ${describe(error)}`));
    }
  }

  /**
   * Send what a person typed on the device (`text.input`, declared and allowed): a turn of the
   * conversation of its room. `false` when the link is down (text is not queued).
   */
  sendText(text: string): boolean {
    this.allowed(TEXT_INPUT, "typed text");
    const message = textInput(text);
    return this.sender?.(message) ?? false;
  }

  /** Report people seen now; `false` when not connected (observations are not queued). */
  personDetected(count: number, confidence: number): boolean {
    this.allowed(PERSON_DETECTION, "this observation");
    const message = personDetected(count, confidence);
    return this.sender?.(message) ?? false;
  }

  /**
   * What occupies the device now: `voice` while it is awake (its microphone goes to the core), a `call`, a `live`
   * view, a `snapshot` being taken, a `tool` call running. Empty when it rests.
   */
  get engaged(): ReadonlySet<Use> {
    return this.engagement.uses;
  }

  /**
   * A person woke the device (a button, a touch, its program): its microphone goes to the core at
   * once, until the core puts it to sleep or `cancel`. `false` when it cannot: no link or audio to
   * the core (a device with a speaker says so aloud), the microphone not open, or a call has it.
   */
  wake(): boolean {
    return this.microphone().wake();
  }

  /** A person cut the device off while awake: back to sleep, the core told. `false` when it was not awake. */
  cancel(): boolean {
    return this.microphone().cancel();
  }

  private microphone(): WakeGate {
    if (this.gate === null) throw new CapabilityNotAllowed("waking needs a voice with a microphone");
    return this.gate;
  }

  private allowed(capability: string, what: string): void {
    if (!this.allows(capability)) {
      throw new CapabilityNotAllowed(`${what} needs the ${capability} capability, declared and allowed`);
    }
  }

  private allows(capability: string): boolean {
    const allowed = this.welcome?.capabilities ?? this.manifest.names;
    return this.manifest.has(capability) && allowed.has(capability);
  }

  /** A message the SDK sends of itself: `false` when not connected or not allowed. */
  private offer(capability: string, message: SatelliteMessage): boolean {
    return this.allows(capability) && (this.sender?.(message) ?? false);
  }

  /** The microphone, heard for the satellite's life, opened again with a growing delay when it fails. */
  private async hear(gate: WakeGate, stop: AbortSignal): Promise<void> {
    const voice = this.options.voice as Voice;
    const backoff = new Backoff(this.backoff);
    while (!stop.aborted) {
      try {
        await voice.listen(gate, stop);
      } catch (error) {
        if (gate.hearing) backoff.reset(); // it heard: a later failure starts over from the shortest delay
        if (!stop.aborted) {
          const seconds = backoff.ms / 1000;
          this.logger.warn(this.messages.format("microphone-failed", { error: describe(error), seconds }));
        }
      } finally {
        gate.deaf();
      }
      if (!(await backoff.wait(stop))) break;
      backoff.grow();
    }
  }

  /** Every wake starts at a glance, told to the body before the voice engages it. */
  private voice(awake: boolean): void {
    if (!awake) {
      this.attention = null;
      this.engagement.end("voice");
      return;
    }
    this.attention = "glance";
    this.call(() => this.body.attention?.("glance"));
    this.engagement.begin("voice");
  }

  /** `intent.attention`: told to the body when it changes while awake; asleep, it no longer applies. */
  private attend(attention: Attention): void {
    if (this.attention === null || this.attention === attention) return;
    this.attention = attention;
    this.call(() => this.body.attention?.(attention));
  }

  /**
   * Woken with no audio to the core. With no link at all, Nestor cannot be reached: the device says
   * so with the bundled voice. Linked, it only logs why: the core does not take this microphone, or
   * its audio is not connected yet.
   */
  private unreachable(): void {
    const welcome = this.connected ? this.welcome : null;
    if (welcome === null) {
      this.logger.warn(this.messages.format("core-unreachable"));
      if (this.recorded !== undefined && !this.recorded.speaking) this.recorded.say("core-unreachable-speech");
    } else if (!(welcome.voice && welcome.capabilities.has(AUDIO_CAPTURE))) {
      this.logger.warn(this.messages.format("wake-not-allowed"));
    } else {
      this.logger.warn(this.messages.format("wake-no-audio"));
    }
  }

  private async token(signal: AbortSignal | undefined): Promise<string> {
    const { tokens } = this.options;
    const device = this.manifest.device.id;
    const saved = await tokens.load(this.core, device);
    if (saved === null) {
      const scanning = this.scan();
      try {
        const { token } = await this.pairing.run(signal);
        await tokens.save(this.core, device, token);
        this.paired = true;
        return token;
      } finally {
        scanning?.abort();
      }
    }
    this.paired = true;
    this.pairing.discard();
    return saved;
  }

  /** Read QR codes while pairing, if the device can: each new enrollment code is handed in. */
  private scan(): AbortController | null {
    const scanner = this.options.pairing?.scanner;
    if (scanner === undefined) return null;
    const stop = new AbortController();
    let last: string | null = null;
    const found = (text: string) => {
      const read = readEnrollment(text);
      if (read === null) {
        this.logger.debug("a QR code that holds no enrollment code");
        return;
      }
      if (read.code === last) return; // the camera sees it in every frame
      last = read.code;
      this.pairing.enroll(text, "enrollment.qr").then(
        (outcome) => this.logger.debug(`scanned enrollment code: ${outcome.status}`),
        (error: unknown) => this.logger.warn(`a scanned enrollment code failed: ${describe(error)}`),
      );
    };
    scanner.scan(found, stop.signal).catch((error: unknown) => {
      if (!stop.signal.aborted) this.logger.warn(this.messages.format("camera-failed", { error: describe(error) }));
    });
    return stop;
  }

  /** One link, until it closes: its close code, and whether it was welcomed. */
  private async linkOnce(
    token: string,
    signal: AbortSignal | undefined,
  ): Promise<{ code: number; reason: string; welcomed: boolean }> {
    const Socket = this.options.webSocket ?? platformWebSocket();
    if (Socket === undefined) throw new Error("this platform has no WebSocket");
    const { welcomeTimeoutMs = 15_000 } = this.options;
    let end: (code: number, reason: string) => void = () => {};
    const ended = new Promise<{ code: number; reason: string }>((resolve) => {
      end = (code, reason) => resolve({ code, reason });
    });
    let welcomed = false;
    let voiceHold = new VoiceHold(null);
    // Once welcomed, for a device that films or can be called: loaded then, a satellite in writing never loads it.
    let sessions: Promise<MediaSessions | null> = Promise.resolve(null);
    // Ends with the link: the update checks and the tool calls running.
    const link = new AbortController();
    const url = linkUrl(this.core, this.manifest.device.id);
    const socket = new Socket(url);
    const send = (message: SatelliteMessage) => {
      if (socket.readyState !== OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    };
    const updates = this.updates;
    const update = (version: string) => {
      if (updates === null || !this.welcome?.capabilities.has(UPDATE)) return;
      void Promise.resolve().then(() => updates.install(version, send)); // after the ack
    };
    const media = (id: string, intent: MediaIntent) => void sessions.then((live) => live?.handle(id, intent));
    const gate = this.gate;
    const dispatcher = new Dispatcher(this.body, send, {
      logger: this.logger,
      display: this.options.text?.display,
      update,
      media,
      ...(gate === null ? {} : { wake: gate.handle.bind(gate) }),
      wakeWord: (setting) => this.applyWakeWord(setting, token),
      tool: (intent) => {
        const allowed = this.allows(TOOLS);
        void Promise.resolve().then(() => this.tools.call(intent, send, link.signal, allowed)); // after the ack
      },
      attention: (attention) => this.attend(attention),
      acknowledge: (meaning) => {
        if (!(this.options.cues ?? MEANINGS).includes(meaning)) return;
        // Never into a call, and the recorded voice never plays it over its words: the sound cuts no words.
        if (!this.engagement.uses.has("call") && this.allows(AUDIO_PLAYBACK)) this.recorded?.cue(meaning);
      },
    });
    socket.onopen = () => {
      this.connections += 1;
      send(hello(this.manifest, token));
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") {
        this.logger.warn("ignoring a binary message on the link");
        return;
      }
      if (dispatcher.handle(event.data) !== "welcomed") return;
      this.welcome = dispatcher.welcome;
      if (welcomed) return;
      welcomed = true;
      this.sender = send;
      this.logger.info(`welcomed in ${this.welcome?.room ?? "?"}`);
      this.call(() => this.body.connected?.(true));
      if (this.welcome?.wake) this.applyWakeWord(this.welcome.wake, token);
      const { voice, camera, onMedia } = this.options;
      if (camera !== undefined && url.startsWith("ws:") && !this.welcome?.capabilities.has(VIDEO_CAPTURE)) {
        this.logger.warn(this.messages.format("link-insecure")); // M7: the device does not film
      }
      const needs = voice === undefined || !this.welcome?.voice ? null : this.audioNeeds(voice);
      if (voice !== undefined && needs !== null) {
        voiceHold = new VoiceHold((stop) =>
          this.audio(voice, token, needs, dispatcher, stop, () => {
            end(LINK_CLOSE.tokenRefused, "the audio offer's token was refused");
          }),
        );
        voiceHold.start();
      }
      if (camera !== undefined || voice !== undefined) {
        const allowed = this.welcome?.capabilities ?? new Set<string>();
        const hold = voiceHold;
        sessions = import("./media.js").then(
          ({ MediaSessions }) =>
            new MediaSessions({
              allowed,
              camera,
              voice,
              offer: (session, offer, stop) => this.offerMedia(session, offer, token, stop),
              send,
              ice: () => dispatcher.ice,
              voiceHold: hold,
              gate,
              onMedia,
              engagement: this.engagement,
              messages: this.messages,
              logger: this.logger,
            }),
          (error: unknown) => {
            this.logger.warn(this.messages.format("media-failed", { error: describe(error) }));
            return null;
          },
        );
      }
      if (updates !== null && this.welcome?.capabilities.has(UPDATE)) this.checkUpdates(updates, send, link.signal);
    };
    socket.onclose = (event) => end(event.code, event.reason);
    socket.onerror = () => {}; // the close that follows says why
    const stop = () => end(1000, "stopped");
    signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => welcomed || end(0, `not welcomed within ${welcomeTimeoutMs} ms`), welcomeTimeoutMs);
    try {
      const closed = await ended;
      return { ...closed, welcomed };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      socket.onopen = socket.onmessage = socket.onclose = null;
      if (socket.readyState <= OPEN) socket.close(1000);
      this.sender = null;
      link.abort();
      await voiceHold.end();
      await (await sessions)?.close();
      if (welcomed) this.call(() => this.body.connected?.(false));
    }
  }

  /**
   * Listen for the household's word (W7), after the settings given before; given by the core (`token`), say how
   * in `observation.wake_word`. The same setting as now is not loaded again, only said, unless something failed
   * that may work this time (fetching or loading the model, the engine itself).
   */
  private applyWakeWord(setting: WakeSetting, token: string | null): void {
    this.wakeWords = this.wakeWords.then(async () => {
      const now = this.listening;
      const same = now !== null && !now.retry && sameSetting(now.setting, setting);
      const applied = same ? now : await this.engineFor(setting, token);
      this.listening = applied;
      if (applied.error !== null) {
        const { engine, error } = applied;
        this.logger.warn(this.messages.format("wake-word-failed", { word: setting.word, engine, error }));
      } else if (!same && applied.engine !== "none") {
        this.logger.info(this.messages.format("wake-word-listening", { word: setting.word }));
      }
      if (token !== null) this.offer(AUDIO_CAPTURE, wakeWord(setting.word, applied.engine, applied.error));
    });
  }

  /** The engine set to `setting`: with its model when it can load one, by keywords otherwise; `none` without one. */
  private async engineFor(setting: WakeSetting, token: string | null): Promise<Listening> {
    const { model, ...request } = setting;
    const engine = this.options.wakeWord;
    let error: string | null = null;
    let retry = false;
    const applied = (how: WakeEngine) => ({ setting, engine: how, error, retry });
    if (model !== undefined && token !== null) {
      if (engine?.formats?.includes(model.format)) {
        try {
          return applied(await engine.listen({ ...request, model: await this.wakeModel(model, token) }));
        } catch (failure) {
          error = describe(failure);
          retry = true;
        }
      } else {
        error = `this device cannot load ${model.format} models`;
      }
    }
    if (engine === undefined) return applied("none");
    try {
      return applied(await engine.listen(request));
    } catch (failure) {
      const why = `the wake word engine failed: ${describe(failure)}`;
      error = error === null ? why : `${error}; ${why}`;
      retry = true;
      return applied("none");
    }
  }

  /** The household's model, fetched as the paired device; rejects unless it is exactly the file described. */
  private async wakeModel(model: WakeModel, token: string): Promise<WakeModelFile> {
    const url = `${this.core}/satellites/${encodeURIComponent(this.manifest.device.id)}/wake-model/${model.sha256}`;
    const response = await this.http(url, { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) throw new HttpError(response.status, `the model could not be fetched: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (bytes.length !== model.size || sha256 !== model.sha256) {
      throw new Error(`the model fetched is not the one described (SHA-256 ${sha256}, ${bytes.length} bytes)`);
    }
    return { format: model.format, sha256, bytes };
  }

  /** Say where the software stands now, then once a day while the link is up (U1). */
  private checkUpdates(
    updates: SoftwareUpdates,
    send: (message: SatelliteMessage) => boolean,
    stop: AbortSignal,
  ): void {
    const run = async () => {
      await updates.welcomed(send);
      while (!stop.aborted) {
        await sleep(UPDATE_CHECK_MS, stop);
        await updates.report(send);
      }
    };
    run().catch(() => {}); // `sleep` rejects when the link ends
  }

  /** What the voice opens, from what the welcome allowed; `null` for no audio at all (A1). */
  private audioNeeds(voice: Voice): MediaNeeds | null {
    const allowed = this.welcome?.capabilities;
    if (allowed === undefined) return null;
    const needs = {
      capture: voice.capture && allowed.has(AUDIO_CAPTURE),
      playback: voice.playback && allowed.has(AUDIO_PLAYBACK),
    };
    return needs.capture || needs.playback ? needs : null;
  }

  /**
   * Audio while the link is up: offered, and offered again with a growing delay when it fails (A3). Each connection
   * takes the ICE servers the core gave last; when it gives new ones, the connection is made again with them as soon
   * as nothing occupies the device, never during a conversation (R1).
   */
  private async audio(
    voice: Voice,
    token: string,
    needs: MediaNeeds,
    ice: Pick<Dispatcher, "ice" | "iceChanged">,
    stop: AbortSignal,
    refused: () => void,
  ): Promise<void> {
    const backoff = new Backoff(this.backoff);
    while (!stop.aborted) {
      let peer: Peer | null = null;
      let finish: (reason: string) => void = () => {};
      const over = new Promise<string>((resolve) => {
        finish = resolve;
      });
      const linkEnded = () => finish("the link ended");
      stop.addEventListener("abort", linkEnded, { once: true });
      try {
        await voice.open(needs);
        stop.throwIfAborted();
        // Read with the servers below, in the same tick: new servers after these redo the connection at rest.
        void ice.iceChanged.then(() => this.engagement.idle()).then(() => finish(RENEW));
        peer = await voice.createPeer(
          {
            onClosed: (reason) => finish(reason),
            onAudio: () => this.call(() => this.body.heartbeat?.()),
          },
          ice.ice,
        );
        await peer.accept(await this.offerAudio(await peer.offer(), token, stop));
        this.audioConnections += 1;
        backoff.reset();
        this.logger.info("audio connected");
        if (needs.capture) this.gate?.use("assistant");
        const reason = await over;
        if (reason === RENEW) {
          this.logger.info("connecting the audio again with the core's new ICE servers");
          continue; // `finally` closes this one; no delay
        }
        if (!stop.aborted) this.logger.warn(this.messages.format("audio-failed", { error: reason }));
      } catch (error) {
        if (stop.aborted) break;
        if (error instanceof Refused) {
          refused();
          break;
        }
        this.logger.warn(this.messages.format("audio-failed", { error: describe(error) }));
      } finally {
        this.gate?.use(null); // asleep without its audio (W4)
        stop.removeEventListener("abort", linkEnded);
        await peer?.close();
        await voice.close().catch((error: unknown) => this.logger.debug(`closing the voice: ${describe(error)}`));
      }
      if (!(await backoff.wait(stop))) break;
      backoff.grow();
    }
  }

  /** The audio connection's offer (A2): the core's answer; `Refused` when it turns the token down. */
  private async offerAudio(offer: SessionDescription, token: string, signal: AbortSignal): Promise<SessionDescription> {
    const response = await this.postOffer("audio", { sdp: offer.sdp, type: offer.type }, token, signal);
    if (response.status === 401) throw new Refused("token refused");
    return this.answer(response, "audio");
  }

  /** Connect for a session the core asked for (M1): its answer, or an error when it no longer waits for it. */
  private async offerMedia(
    session: string,
    offer: SessionDescription,
    token: string,
    signal: AbortSignal,
  ): Promise<SessionDescription> {
    const response = await this.postOffer("media", { session, sdp: offer.sdp, type: offer.type }, token, signal);
    return this.answer(response, "media");
  }

  /** `POST /satellites/{device_id}/{kind}` with an offer, as the paired device. */
  private postOffer(kind: "audio" | "media", body: object, token: string, signal: AbortSignal): Promise<Response> {
    return this.http(`${this.core}/satellites/${encodeURIComponent(this.manifest.device.id)}/${kind}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  }

  private async answer(response: Response, kind: "audio" | "media"): Promise<SessionDescription> {
    if (!response.ok) throw new HttpError(response.status, `${kind} offer: HTTP ${response.status}`);
    return parseAnswer(await response.json(), `${kind} answer`);
  }

  private call(action: () => void): void {
    callBody(this.logger, action);
  }
}
