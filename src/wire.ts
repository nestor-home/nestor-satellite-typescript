/**
 * What a satellite and the core say to each other.
 *
 * Messages on the link, a WebSocket: one JSON envelope `{type, id, at, payload}` per text frame.
 *
 * The satellite sends `hello` (its manifest and token) first, then `ack`s, observations
 * (`observation.wake`, `observation.wake.cancelled`, `observation.wake_word` and `observation.tool.result`
 * included), typed text, `update.status` and `media.snapshot`; the core sends `welcome` and `intent.*`
 * (`intent.media.*`, `intent.listen`, `intent.sleep`, `intent.wake_word`, `intent.tool.call`,
 * `intent.acknowledge`, `intent.attention` and `intent.ice` included). Reading is strict about the messages this SDK knows (a malformed one is a
 * `ProtocolError`) and lenient about the ones it does not: an unknown type from a newer core is
 * returned as `null`, so it never breaks an older driver.
 *
 * Bodies of the pairing endpoints (`pairing.*` schemas): requests and proofs the satellite sends,
 * tickets, states and errors it reads. And the core's answer to an audio or a media offer.
 */

import {
  ATTENTIONS,
  type Attention,
  BEHAVIORS,
  type Behavior,
  type EnrollmentMethod,
  EXPRESSIONS,
  type Expression,
  MAX_SOFTWARE,
  type Manifest,
  type ManifestJson,
  MEANINGS,
  type Meaning,
  ProtocolError,
} from "./protocol.js";

const MAX_ID = 64;
/** `input.text`: what a person typed, 1 to 4,000 characters. */
export const MAX_INPUT_TEXT = 4000;
/** `intent.text`: the assistant's words, up to 16,000 characters. */
export const MAX_SHOWN_TEXT = 16_000;
/** `media.snapshot`: a still picture, at most 4,000,000 characters of base64 (about 3 MB of JPEG). */
export const MAX_SNAPSHOT = 4_000_000;
/** `intent.media.open`: a session lasts 1 to 3,600 s at most. */
export const MAX_SESSION_S = 3600;
/** `observation.wake`: a wake word holds 1 to 64 characters. */
export const MAX_WAKE_WORD = 64;
/** `welcome.wake` and `intent.wake_word`: at most 10 other spellings of the word, each 1 to 64 characters. */
export const MAX_WAKE_VARIANTS = 10;
/** `intent.tool.call`: a call's id holds 1 to 64 characters. */
export const MAX_TOOL_CALL_ID = 64;
/** `observation.tool.result`: what a tool returns is cut to 8,000 characters, why it failed to 500. */
export const MAX_TOOL_OUTPUT = 8000;
export const MAX_TOOL_ERROR = 500;
/** The sensitivity when nothing else says: the engine's own balance between false wakes and misses. */
export const DEFAULT_WAKE_SENSITIVITY = 0.5;
/** `welcome.ice` and `intent.ice`: 0 to 4 servers, each with 1 to 8 URLs. */
export const MAX_ICE_SERVERS = 4;
export const MAX_ICE_URLS = 8;
/** An ICE server's URL: STUN or TURN, plain or over TLS. */
export const ICE_URL = /^(stun|stuns|turn|turns):\S+$/;
/** An ICE server's URL, username and credential: 1 to 512 characters each. */
export const MAX_ICE_TEXT = 512;
/** A dedicated model's format: free text, lower case (`livekit-v2`, `openwakeword`, a custom one). */
export const WAKE_MODEL_FORMAT = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

export interface Envelope<Type extends string, Payload> {
  readonly type: Type;
  readonly id: string;
  readonly at: string;
  readonly payload: Payload;
}

export type HelloMessage = Envelope<"hello", { readonly manifest: ManifestJson; readonly token: string }>;
export type AckMessage = Envelope<"ack", { readonly of: string }>;
export type PersonDetectedMessage = Envelope<
  "observation.person.detected",
  { readonly count: number; readonly confidence: number }
>;
export type SpeechActivityMessage = Envelope<"observation.speech.activity", { readonly active: boolean }>;
/** What woke the device: its word, a person (a button, a touch, its program), or the core's `intent.listen` (W5). */
export const WAKE_BY = ["word", "manual", "listen"] as const;
export type WakeBy = (typeof WAKE_BY)[number];
export type WakeMessage = Envelope<
  "observation.wake",
  { readonly by: "word"; readonly word: string; readonly score: number } | { readonly by: Exclude<WakeBy, "word"> }
>;
export type WakeCancelledMessage = Envelope<"observation.wake.cancelled", Record<string, never>>;
/** How the device listens for the household's word: by keywords, with a dedicated model, or not at all. */
export const WAKE_ENGINES = ["keywords", "model", "none"] as const;
export type WakeEngine = (typeof WAKE_ENGINES)[number];
/** `observation.wake_word`: why a dedicated model could not be used holds 1 to 500 characters. */
export const MAX_WAKE_ERROR = 500;
export type WakeWordMessage = Envelope<
  "observation.wake_word",
  { readonly word: string; readonly engine: WakeEngine; readonly error?: string }
>;
/** What a tool call gave: its text (`output`), or why it failed (`error`), never both. */
export type ToolOutcome = { readonly output: string } | { readonly error: string };
export type ToolResultMessage = Envelope<"observation.tool.result", { readonly call_id: string } & ToolOutcome>;
export type TextInputMessage = Envelope<"input.text", { readonly text: string }>;
/** Where the device's own software stands: `version` goes with every state but `current`. */
export const UPDATE_STATES = ["current", "available", "installing", "failed"] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];
export type UpdateStatusMessage = Envelope<
  "update.status",
  { readonly state: "current" } | { readonly state: Exclude<UpdateState, "current">; readonly version: string }
>;
/** The still picture asked by the intent `of`: a JPEG, in base64. */
export type MediaSnapshotMessage = Envelope<"media.snapshot", { readonly of: string; readonly jpeg: string }>;
/** Everything a satellite sends. */
export type SatelliteMessage =
  | HelloMessage
  | AckMessage
  | PersonDetectedMessage
  | SpeechActivityMessage
  | WakeMessage
  | WakeCancelledMessage
  | WakeWordMessage
  | ToolResultMessage
  | TextInputMessage
  | UpdateStatusMessage
  | MediaSnapshotMessage;

/** A fresh message id: 32 hex characters (works outside secure contexts, unlike `randomUUID`). */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function envelope<Type extends string, Payload>(type: Type, payload: Payload): Envelope<Type, Payload> {
  return { type, id: newId(), at: new Date().toISOString(), payload };
}

/** The first message of a link: the manifest, and the token that proves the device was paired. */
export function hello(manifest: Manifest, token: string): HelloMessage {
  if (typeof token !== "string" || token.length === 0 || token.length > 128) {
    throw new ProtocolError("a token is 1 to 128 characters");
  }
  return envelope("hello", { manifest: manifest.toJSON(), token });
}

export function ack(intentId: string): AckMessage {
  return envelope("ack", { of: intentId });
}

export function personDetected(count: number, confidence: number): PersonDetectedMessage {
  if (!Number.isInteger(count) || count < 0) {
    throw new ProtocolError(`a person count is a non-negative integer, not ${String(count)}`);
  }
  return envelope("observation.person.detected", { count, confidence: unit(confidence, "confidence") });
}

export function speechActivity(active: boolean): SpeechActivityMessage {
  if (typeof active !== "boolean") throw new ProtocolError("speech activity is true or false");
  return envelope("observation.speech.activity", { active });
}

/** The device woke (W2, W3, W5): by its `word`, heard with `score`; by a person or the core's `intent.listen`, with neither. */
export function wake(by: "word", word: string, score: number): WakeMessage;
export function wake(by: Exclude<WakeBy, "word">): WakeMessage;
export function wake(by: WakeBy, word?: string, score?: number): WakeMessage {
  if (!WAKE_BY.includes(by)) throw new ProtocolError(`observation.wake: unknown trigger ${JSON.stringify(by)}`);
  if (by !== "word") {
    if (word !== undefined || score !== undefined) {
      throw new ProtocolError("observation.wake: a word and its score go with a wake by word only");
    }
    return envelope("observation.wake", { by });
  }
  return envelope("observation.wake", {
    by,
    word: wakeWordText(word, "observation.wake.word"),
    score: unit(score, "observation.wake.score"),
  });
}

/** A person cut the device off while it was awake (W4). */
export function wakeCancelled(): WakeCancelledMessage {
  return envelope("observation.wake.cancelled", {});
}

/**
 * The household's word applied (W7): how the device listens for it now, and why a dedicated model the core gave
 * could not be used (`null`: nothing went wrong, and the field is left out). `none`: it has no wake word engine.
 */
export function wakeWord(word: string, engine: WakeEngine, error: string | null): WakeWordMessage {
  if (!WAKE_ENGINES.includes(engine)) {
    throw new ProtocolError(`observation.wake_word: unknown engine ${JSON.stringify(engine)}`);
  }
  return envelope("observation.wake_word", {
    word: wakeWordText(word, "observation.wake_word.word"),
    engine,
    ...(error === null ? {} : { error: bounded(error, MAX_WAKE_ERROR, "observation.wake_word.error") }),
  });
}

/** What the tool call `callId` gave: its output cut to 8,000 characters, or why it failed cut to 500. */
export function toolResult(callId: string, outcome: ToolOutcome): ToolResultMessage {
  const call_id = toolCallId(callId, "observation.tool.result.call_id");
  if ("output" in outcome) {
    const { output } = outcome;
    if (typeof output !== "string") throw new ProtocolError("observation.tool.result.output must be a string");
    return envelope("observation.tool.result", { call_id, output: cut(output, MAX_TOOL_OUTPUT) });
  }
  return envelope("observation.tool.result", {
    call_id,
    error: bounded(outcome.error, MAX_TOOL_ERROR, "observation.tool.result.error"),
  });
}

/** `text` cut to `max` characters (code points); empty, it is refused. */
function bounded(text: string, max: number, where: string): string {
  if (typeof text !== "string" || text.length === 0) throw new ProtocolError(`${where} cannot be empty`);
  return cut(text, max);
}

/** `text` cut to `max` characters (code points), an ellipsis marking the cut. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text; // never more code points than UTF-16 units
  const all = [...text];
  return all.length <= max ? text : `${all.slice(0, max - 1).join("")}…`;
}

function toolCallId(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOOL_CALL_ID) {
    throw new ProtocolError(`${where} must be 1 to ${MAX_TOOL_CALL_ID} characters`);
  }
  return value;
}

function wakeWordText(word: unknown, where: string): string {
  const length = typeof word === "string" ? characters(word) : 0;
  if (length === 0 || length > MAX_WAKE_WORD) {
    throw new ProtocolError(`${where}: a wake word holds 1 to ${MAX_WAKE_WORD} characters`);
  }
  return word as string;
}

/** What a person typed on the device: a turn of its room's conversation. */
export function textInput(text: string): TextInputMessage {
  const length = typeof text === "string" ? characters(text) : 0;
  if (length === 0 || length > MAX_INPUT_TEXT) {
    throw new ProtocolError(`typed text is 1 to ${MAX_INPUT_TEXT} characters, not ${length}`);
  }
  return envelope("input.text", { text });
}

/** Where the device's software stands (`device.update`): nothing newer, or `version` found, installing or failed. */
export function updateStatus(state: UpdateState, version?: string): UpdateStatusMessage {
  if (state === "current") {
    if (version !== undefined) throw new ProtocolError("update.status: no version goes with current");
    return envelope("update.status", { state });
  }
  if (!UPDATE_STATES.includes(state)) throw new ProtocolError(`update.status: unknown state ${JSON.stringify(state)}`);
  return envelope("update.status", { state, version: softwareVersion(version, `update.status.version`) });
}

/** The still picture asked by the intent `of` (`intent.media.snapshot`), a JPEG. */
export function mediaSnapshot(of: string, jpeg: Uint8Array): MediaSnapshotMessage {
  let binary = "";
  for (let i = 0; i < jpeg.length; i += 0x8000) binary += String.fromCharCode(...jpeg.subarray(i, i + 0x8000));
  const encoded = btoa(binary);
  if (encoded.length === 0 || encoded.length > MAX_SNAPSHOT) {
    throw new ProtocolError(`media.snapshot: a still picture holds 1 to ${MAX_SNAPSHOT} characters in base64`);
  }
  return envelope("media.snapshot", { of, jpeg: encoded });
}

function softwareVersion(version: unknown, where: string): string {
  if (typeof version !== "string" || version.length === 0 || version.length > MAX_SOFTWARE) {
    throw new ProtocolError(`${where} must be 1 to ${MAX_SOFTWARE} characters`);
  }
  return version;
}

/** Characters as JSON Schema counts them (code points), not UTF-16 units. */
function characters(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/** Answer to `hello`: where the device is and what the household allowed it to do. */
export interface Welcome {
  readonly type: "welcome";
  readonly deviceId: string;
  readonly room: string;
  readonly capabilities: ReadonlySet<string>;
  /**
   * The core talks with the device: a device allowed audio offers its voice (A1). Without, its audio
   * only serves the calls a person opens. `true` when the core does not say.
   */
  readonly voice: boolean;
  /** The household's wake word, for a device allowed `audio.capture`; `null` when the core does not say. */
  readonly wake: WakeSetting | null;
  /**
   * The ICE servers as the welcome gave them; empty when the core has none. Each `intent.ice` replaces them for every
   * new connection (R1): the SDK keeps the last ones, these credentials expire.
   */
  readonly ice: readonly IceServer[];
}

/**
 * A STUN or TURN server the core says to reach it through, named as the W3C's `RTCIceServer`. A TURN server comes
 * with credentials made for this device, which expire: the core sends fresh ones (`intent.ice`) before.
 */
export interface IceServer {
  /** 1 to 8 `stun:`, `stuns:`, `turn:` or `turns:` URLs. */
  readonly urls: readonly string[];
  /** With `credential` on a server with a TURN URL, neither on a STUN server. */
  readonly username?: string;
  readonly credential?: string;
}

/**
 * The ICE servers to use from now on (R1): every new connection takes them, and the voice's is made again with them
 * once nothing occupies the device; a media session keeps its own.
 */
export interface IceIntent {
  readonly type: "intent.ice";
  readonly servers: readonly IceServer[];
}

/** A model trained for the household's word, fetched from the core by its SHA-256. */
export interface WakeModel {
  /** 64 lowercase hex characters. */
  readonly sha256: string;
  /** Bytes. */
  readonly size: number;
  /** What kind of model it is (`WAKE_MODEL_FORMAT`): an engine registered for it loads it. */
  readonly format: string;
}

/**
 * The household's one wake word: its written variants, how easily it wakes, and the model trained for it if there
 * is one.
 */
export interface WakeSetting {
  /** As people say it: 1 to 64 characters. */
  readonly word: string;
  /** Other spellings that should wake it too ("Ritchie", "Richi"): up to 10, each 1 to 64 characters, unique. */
  readonly variants: readonly string[];
  /** From 0 to 1: higher wakes more easily (fewer misses, more false wakes); 0.5 by default. */
  readonly sensitivity: number;
  /** Absent when the household has none. */
  readonly model?: WakeModel;
}

/** The household's word or its model changed (W7): listen for it from now on. Needs `audio.capture`. */
export interface WakeWordIntent extends WakeSetting {
  readonly type: "intent.wake_word";
}

export interface BehaviorIntent {
  readonly type: "intent.behavior";
  readonly behavior: Behavior;
}

export interface ExpressionIntent {
  readonly type: "intent.expression";
  readonly expression: Expression;
  /** 0 to 1; 1 when the core does not say. */
  readonly intensity: number;
}

export interface BeatIntent {
  readonly type: "intent.beat";
}

/** Make the device noticed for a few seconds, so a person tells it apart. Needs `device.identify`. */
export interface IdentifyIntent {
  readonly type: "intent.identify";
}

/** The assistant's words, to show. `final`: the last message of a turn. Needs `text.display`. */
export interface TextIntent {
  readonly type: "intent.text";
  readonly text: string;
  /** `true` when the core does not say. */
  readonly final: boolean;
}

/**
 * A person asks the device to install `version` of its software, and start again on it. Needs
 * `device.update`; the device installs it only when it is the newer version it found itself.
 */
export interface UpdateIntent {
  readonly type: "intent.update";
  readonly version: string;
}

/**
 * A person opened a session: connect for it at once, with the camera's video when `video`, the
 * microphone and the speaker both ways when `audio` (a call), for `maxS` seconds at most (M1, M2).
 */
export interface MediaOpenIntent {
  readonly type: "intent.media.open";
  readonly session: string;
  readonly video: boolean;
  readonly audio: boolean;
  readonly maxS: number;
}

/** End the session `session` now (M2). */
export interface MediaCloseIntent {
  readonly type: "intent.media.close";
  readonly session: string;
}

/** Take a still picture now and send it (`media.snapshot`, of this intent's id). Needs `video.capture`. */
export interface SnapshotIntent {
  readonly type: "intent.media.snapshot";
}

export type MediaIntent = MediaOpenIntent | MediaCloseIntent | SnapshotIntent;

/** Listen for the answer to what the core just said aloud (W5): only right after its voice played. Needs `audio.capture`. */
export interface ListenIntent {
  readonly type: "intent.listen";
}

/**
 * Back to sleep (W4), whatever reason the core gives (`ended`, `no_speech`, `done` after a quick action): none is a
 * reason to stay awake.
 */
export interface SleepIntent {
  readonly type: "intent.sleep";
}

export type WakeIntent = ListenIntent | SleepIntent;

/**
 * The assistant calls one of the device's tools (`device.tools`): answer with `observation.tool.result` of the
 * same `callId`.
 */
export interface ToolCallIntent {
  readonly type: "intent.tool.call";
  readonly callId: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/**
 * Show what `meaning` says of the turn, briefly and never with speech (a sound, a nod, a light). Sent only to a device
 * allowed `device.acknowledge`.
 */
export interface AcknowledgeIntent {
  readonly type: "intent.acknowledge";
  readonly meaning: Meaning;
}
/** The exchange goes on: give the person full attention until sleep (`conversation`). Sent to a device that wakes. */
export interface AttentionIntent {
  readonly type: "intent.attention";
  readonly attention: Attention;
}

export type Intent =
  | BehaviorIntent
  | ExpressionIntent
  | BeatIntent
  | IdentifyIntent
  | TextIntent
  | UpdateIntent
  | MediaIntent
  | WakeIntent
  | WakeWordIntent
  | ToolCallIntent
  | AcknowledgeIntent
  | AttentionIntent
  | IceIntent;
export type CoreMessage = Welcome | Intent;

export interface Received {
  readonly id: string;
  /** `null`: a message type this SDK does not know (sent by a newer core). */
  readonly message: CoreMessage | null;
}

/** Read a message from the core (already parsed from JSON). */
export function parse(data: unknown): Received {
  if (!isRecord(data)) throw new ProtocolError("a message is a JSON object");
  exactKeys(data, ["type", "id", "at", "payload"], ["type", "id", "at", "payload"], "message");
  const { type, id, at, payload } = data;
  if (typeof type !== "string") throw new ProtocolError("message type must be a string");
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_ID) {
    throw new ProtocolError(`message id must be 1 to ${MAX_ID} characters`);
  }
  if (typeof at !== "string" || !DATE_TIME.test(at) || Number.isNaN(Date.parse(at))) {
    throw new ProtocolError(`message time ${JSON.stringify(at)} is not an ISO 8601 date-time`);
  }
  if (!isRecord(payload)) throw new ProtocolError(`${type}: payload must be an object`);
  return { id, message: read(type, payload) };
}

function read(type: string, payload: Record<string, unknown>): CoreMessage | null {
  switch (type) {
    case "welcome": {
      exactKeys(
        payload,
        ["device_id", "room", "capabilities", "voice", "wake", "ice"],
        ["device_id", "room", "capabilities"],
        type,
      );
      const { device_id, room, capabilities, voice, wake, ice } = payload;
      if (typeof device_id !== "string" || typeof room !== "string") {
        throw new ProtocolError("welcome: device_id and room must be strings");
      }
      if (!isStrings(capabilities)) {
        throw new ProtocolError("welcome: capabilities must be a list of strings");
      }
      if (voice !== undefined && typeof voice !== "boolean")
        throw new ProtocolError("welcome: voice must be a boolean");
      return {
        type,
        deviceId: device_id,
        room,
        capabilities: new Set(capabilities),
        voice: voice ?? true,
        wake: wake === undefined ? null : wakeSetting(wake, `${type}.wake`),
        ice: ice === undefined ? [] : iceServers(ice, `${type}.ice`),
      };
    }
    case "intent.ice":
      exactKeys(payload, ["servers"], ["servers"], type);
      return { type, servers: iceServers(payload.servers, `${type}.servers`) };
    case "intent.wake_word":
      return { type, ...wakeSetting(payload, type) };
    case "intent.behavior": {
      exactKeys(payload, ["behavior"], ["behavior"], type);
      return { type, behavior: member(BEHAVIORS, payload.behavior, `${type}.behavior`) };
    }
    case "intent.expression": {
      exactKeys(payload, ["expression", "intensity"], ["expression"], type);
      const expression = member(EXPRESSIONS, payload.expression, `${type}.expression`);
      const intensity = payload.intensity === undefined ? 1 : unit(payload.intensity, `${type}.intensity`);
      return { type, expression, intensity };
    }
    case "intent.text": {
      exactKeys(payload, ["text", "final"], ["text"], type);
      const { text, final } = payload;
      const length = typeof text === "string" ? characters(text) : 0;
      if (length === 0 || length > MAX_SHOWN_TEXT) {
        throw new ProtocolError(`${type}.text must be 1 to ${MAX_SHOWN_TEXT} characters`);
      }
      if (final !== undefined && typeof final !== "boolean") throw new ProtocolError(`${type}.final must be a boolean`);
      return { type, text: text as string, final: final ?? true };
    }
    case "intent.update":
      exactKeys(payload, ["version"], ["version"], type);
      return { type, version: softwareVersion(payload.version, `${type}.version`) };
    case "intent.media.open": {
      exactKeys(payload, ["session", "video", "audio", "max_s"], ["session", "video", "audio", "max_s"], type);
      const { video, audio, max_s } = payload;
      if (typeof video !== "boolean" || typeof audio !== "boolean") {
        throw new ProtocolError(`${type}: video and audio must be booleans`);
      }
      if (typeof max_s !== "number" || !Number.isInteger(max_s) || max_s < 1 || max_s > MAX_SESSION_S) {
        throw new ProtocolError(`${type}.max_s must be an integer from 1 to ${MAX_SESSION_S}`);
      }
      return { type, session: session(payload.session, type), video, audio, maxS: max_s };
    }
    case "intent.media.close":
      exactKeys(payload, ["session"], ["session"], type);
      return { type, session: session(payload.session, type) };
    case "intent.sleep":
      return { type }; // any intent.sleep puts the device to sleep (W4), whatever its reason
    case "intent.tool.call": {
      exactKeys(payload, ["call_id", "name", "arguments"], ["call_id", "name", "arguments"], type);
      const { name } = payload;
      if (typeof name !== "string" || name.length === 0) throw new ProtocolError(`${type}.name must be a string`);
      return {
        type,
        callId: toolCallId(payload.call_id, `${type}.call_id`),
        name,
        arguments: record(payload.arguments, `${type}.arguments`),
      };
    }
    case "intent.acknowledge":
      exactKeys(payload, ["meaning"], ["meaning"], type);
      return { type, meaning: member(MEANINGS, payload.meaning, `${type}.meaning`) };
    case "intent.attention":
      exactKeys(payload, ["attention"], ["attention"], type);
      return { type, attention: member(ATTENTIONS, payload.attention, `${type}.attention`) };
    case "intent.beat":
    case "intent.identify":
    case "intent.listen":
    case "intent.media.snapshot":
      exactKeys(payload, [], [], type);
      return { type };
    default:
      return null;
  }
}

function wakeSetting(value: unknown, where: string): WakeSetting {
  const setting = record(value, where);
  exactKeys(setting, ["word", "variants", "sensitivity", "model"], ["word", "variants", "sensitivity"], where);
  const word = wakeWordText(setting.word, `${where}.word`);
  const { variants } = setting;
  if (!isStrings(variants) || variants.length > MAX_WAKE_VARIANTS || new Set(variants).size !== variants.length) {
    throw new ProtocolError(`${where}.variants: up to ${MAX_WAKE_VARIANTS} different strings`);
  }
  for (const [i, variant] of variants.entries()) wakeWordText(variant, `${where}.variants[${i}]`);
  const sensitivity = unit(setting.sensitivity, `${where}.sensitivity`);
  if (setting.model === undefined) return { word, variants, sensitivity }; // never null: an unset field is absent
  const model = record(setting.model, `${where}.model`);
  exactKeys(model, ["sha256", "size", "format"], ["sha256", "size", "format"], `${where}.model`);
  const { sha256, size } = model;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new ProtocolError(`${where}.model.sha256 must be 64 lowercase hex characters`);
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1) {
    throw new ProtocolError(`${where}.model.size must be a positive integer`);
  }
  const { format } = model;
  if (typeof format !== "string" || !WAKE_MODEL_FORMAT.test(format)) {
    throw new ProtocolError(`${where}.model.format must match ${WAKE_MODEL_FORMAT.source}`);
  }
  return { word, variants, sensitivity, model: { sha256, size, format } };
}

function iceServers(value: unknown, where: string): IceServer[] {
  if (!Array.isArray(value) || value.length > MAX_ICE_SERVERS) {
    throw new ProtocolError(`${where}: a list of up to ${MAX_ICE_SERVERS} servers`);
  }
  return value.map((item, i) => {
    const at = `${where}[${i}]`;
    const server = record(item, at);
    exactKeys(server, ["urls", "username", "credential"], ["urls"], at);
    const { urls, username, credential } = server;
    if (
      !isStrings(urls) ||
      urls.length === 0 ||
      urls.length > MAX_ICE_URLS ||
      !urls.every((url) => iceText(url) && ICE_URL.test(url))
    ) {
      throw new ProtocolError(`${at}.urls: 1 to ${MAX_ICE_URLS} stun:, stuns:, turn: or turns: URLs`);
    }
    const relays = urls.some((url) => url.startsWith("turn"));
    if (username === undefined && credential === undefined) {
      if (relays) {
        throw new ProtocolError(`${at}: a TURN server comes with a username and a credential`);
      }
      return { urls };
    }
    if (!relays) {
      throw new ProtocolError(`${at}: only a TURN server comes with a username and a credential`);
    }
    if (!iceText(username) || !iceText(credential)) {
      throw new ProtocolError(`${at}: a username and a credential go together, 1 to ${MAX_ICE_TEXT} characters each`);
    }
    return { urls, username, credential };
  });
}

/** An ICE server's URL, username or credential: 1 to `MAX_ICE_TEXT` characters. */
function iceText(text: unknown): text is string {
  return typeof text === "string" && text.length > 0 && characters(text) <= MAX_ICE_TEXT;
}

function session(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID) {
    throw new ProtocolError(`${where}.session must be 1 to ${MAX_ID} characters`);
  }
  return value;
}

/**
 * The core's answer to an offer (`POST /satellites/{device_id}/audio` or `/media`); other fields
 * are ignored.
 */
export function parseAnswer(data: unknown, where = "audio answer"): { readonly sdp: string; readonly type: "answer" } {
  const body = record(data, where);
  if (typeof body.sdp !== "string" || body.type !== "answer") {
    throw new ProtocolError(`${where}: the core did not answer with an SDP answer`);
  }
  return { sdp: body.sdp, type: "answer" };
}

// Pairing bodies.

export const PAIRING_STATUSES = ["pending", "approved", "claimed", "expired"] as const;
export type PairingStatus = (typeof PAIRING_STATUSES)[number];
export const PAIRING_ERRORS = [
  "invalid_request",
  "protocol_unsupported",
  "too_many_pending",
  "too_many_attempts",
  "enrollment_refused",
  "not_pending",
] as const;
export type PairingErrorCode = (typeof PAIRING_ERRORS)[number];
/** Why an enrollment code pairs nothing. */
export const REFUSAL_REASONS = ["unknown", "expired", "used", "cancelled"] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export interface EnrollmentProof {
  readonly enrollment_code: string;
  readonly method: EnrollmentMethod;
}

/** `POST /satellites/pairings`: the manifest, with the enrollment code the device was given, if any. */
export interface PairingRequest {
  readonly manifest: ManifestJson;
  readonly enrollment_code?: string;
  readonly method?: EnrollmentMethod;
}

export function pairingRequest(manifest: Manifest, proof: EnrollmentProof | null = null): PairingRequest {
  return proof === null ? { manifest: manifest.toJSON() } : { manifest: manifest.toJSON(), ...proof };
}

/** `POST /satellites/pairings/{pairing_id}/enrollment`: a pending device's enrollment code. */
export function enrollmentProof(code: string, method: EnrollmentMethod): EnrollmentProof {
  return { enrollment_code: code, method };
}

/** The answer to a pairing request. */
export interface PairingTicket {
  readonly pairingId: string;
  readonly status: PairingStatus;
  readonly expiresAt: string;
  /** The 6 digits to present, when the device is pending without a proof. */
  readonly deviceCode: string | null;
}

/** Where a pairing stands. */
export interface PairingState {
  readonly status: PairingStatus;
  /** Handed out once, with the first `approved` answer. */
  readonly token: string | null;
  readonly deviceId: string | null;
  readonly room: string | null;
  readonly capabilities: ReadonlySet<string> | null;
  /** A person asks the pending device to make itself noticed. */
  readonly identify: boolean;
}

/** An error answer of the pairing endpoints. `detail` is English, for logs only. */
export interface PairingErrorBody {
  readonly error: PairingErrorCode;
  readonly detail: string;
  readonly reason: RefusalReason | null;
  readonly retryAfterS: number | null;
}

export function parseTicket(data: unknown): PairingTicket {
  const body = record(data, "pairing.ticket");
  exactKeys(
    body,
    ["pairing_id", "status", "expires_at", "device_code"],
    ["pairing_id", "status", "expires_at"],
    "pairing.ticket",
  );
  const { pairing_id, status, expires_at, device_code } = body;
  if (typeof pairing_id !== "string" || pairing_id.length === 0) {
    throw new ProtocolError("pairing.ticket: pairing_id must be a string");
  }
  if (typeof expires_at !== "string" || Number.isNaN(Date.parse(expires_at))) {
    throw new ProtocolError("pairing.ticket: expires_at must be a date-time");
  }
  if (device_code !== undefined && (typeof device_code !== "string" || !/^\d{6}$/.test(device_code))) {
    throw new ProtocolError("pairing.ticket: device_code must be 6 digits");
  }
  return {
    pairingId: pairing_id,
    status: member(PAIRING_STATUSES, status, "pairing.ticket.status"),
    expiresAt: expires_at,
    deviceCode: device_code ?? null,
  };
}

export function parseState(data: unknown): PairingState {
  const body = record(data, "pairing.state");
  exactKeys(body, ["status", "token", "device_id", "room", "capabilities", "identify"], ["status"], "pairing.state");
  const { status, token, device_id, room, capabilities, identify } = body;
  if (token !== undefined && (typeof token !== "string" || token.length === 0)) {
    throw new ProtocolError("pairing.state: token must be a non-empty string");
  }
  for (const [name, value] of [
    ["device_id", device_id],
    ["room", room],
  ] as const) {
    if (value !== undefined && typeof value !== "string")
      throw new ProtocolError(`pairing.state: ${name} must be a string`);
  }
  if (capabilities !== undefined && !isStrings(capabilities)) {
    throw new ProtocolError("pairing.state: capabilities must be a list of strings");
  }
  if (identify !== undefined && identify !== true) throw new ProtocolError("pairing.state: identify is only ever true");
  return {
    status: member(PAIRING_STATUSES, status, "pairing.state.status"),
    token: (token as string | undefined) ?? null,
    deviceId: (device_id as string | undefined) ?? null,
    room: (room as string | undefined) ?? null,
    capabilities: capabilities === undefined ? null : new Set(capabilities),
    identify: identify === true,
  };
}

/** An error answer; `null` when the body is not one (a proxy's page, a crash). */
export function parseError(data: unknown): PairingErrorBody | null {
  try {
    const body = record(data, "pairing.error");
    exactKeys(body, ["error", "detail", "reason", "retry_after_s"], ["error", "detail"], "pairing.error");
    const { error, detail, reason, retry_after_s } = body;
    if (typeof detail !== "string") return null;
    if (retry_after_s !== undefined && (!Number.isInteger(retry_after_s) || (retry_after_s as number) < 0)) return null;
    return {
      error: member(PAIRING_ERRORS, error, "pairing.error.error"),
      detail,
      reason: reason === undefined ? null : member(REFUSAL_REASONS, reason, "pairing.error.reason"),
      retryAfterS: (retry_after_s as number | undefined) ?? null,
    };
  } catch {
    return null;
  }
}

function record(data: unknown, where: string): Record<string, unknown> {
  if (!isRecord(data)) throw new ProtocolError(`${where}: expected a JSON object`);
  return data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  where: string,
): void {
  const unexpected = Object.keys(value).filter((k) => !allowed.includes(k));
  if (unexpected.length > 0) throw new ProtocolError(`${where}: unexpected ${unexpected.join(", ")}`);
  const missing = required.filter((k) => !(k in value));
  if (missing.length > 0) throw new ProtocolError(`${where}: missing ${missing.join(", ")}`);
}

function member<T extends string>(values: readonly T[], value: unknown, where: string): T {
  const found = values.find((v) => v === value);
  if (found === undefined) throw new ProtocolError(`${where}: ${JSON.stringify(value)} is not one of ${values}`);
  return found;
}

function unit(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new ProtocolError(`${where}: expected a number between 0 and 1, not ${JSON.stringify(value)}`);
  }
  return value;
}
