/**
 * Write a Nestor satellite in TypeScript: pair with the core, hold its link, talk with the assistant
 * in writing, carry out its intents and report observations, following the `nestor.satellite/1`
 * protocol.
 *
 * This entry point runs anywhere (browsers, Node, workers) and needs no WebRTC: the link is the
 * platform's `WebSocket`. A satellite that talks aloud adds a voice: `browserVoice` in
 * `@nestor-home/satellite/voice`, `nodeVoice` (with the audio and token file) in
 * `@nestor-home/satellite/node`. A satellite that films adds a camera: `browserCamera` in
 * `@nestor-home/satellite/video`.
 */

export type {
  Gate,
  MediaNeeds,
  Peer,
  PeerEvents,
  RecordedSentence,
  RecordedVoice,
  SessionDescription,
  Voice,
} from "./audio.js";
export { atVolume } from "./audio.js";
export type { Body } from "./body.js";
export {
  DEVICE_CODE,
  ENROLLMENT_ALPHABET,
  ENROLLMENT_LENGTH,
  groupEnrollmentCode,
  normalizeEnrollmentCode,
  type PairingUri,
  parsePairingUri,
  readEnrollment,
} from "./codes.js";
export { Dispatcher, type Handlers, type Outcome, type TextDisplay } from "./dispatch.js";
export { USES, type Use } from "./engaged.js";
export { LOCALES, type Locale, type MessageArgs, type MessageId, Messages, negotiateLocale } from "./i18n.js";
export {
  LINK_CLOSE,
  linkUrl,
  type WebSocketConstructor,
  type WebSocketLike,
} from "./link.js";
export { type Logger, quietLogger } from "./log.js";
export type { Camera, MediaIndicator } from "./media.js";
export {
  type EnrollOutcome,
  type Fetch,
  HttpError,
  type Paired,
  Pairing,
  PairingError,
  type PairingOptions,
  type PairingOutputs,
} from "./pairing.js";
export {
  ACKNOWLEDGE,
  AUDIO_CAPTURE,
  AUDIO_PLAYBACK,
  BEHAVIORS,
  type Behavior,
  type Capability,
  capability,
  Device,
  type DeviceInit,
  ENROLLMENT_METHODS,
  type EnrollmentMethod,
  EXPRESSION,
  EXPRESSIONS,
  type Expression,
  HEAD_MOTION,
  IDENTIFY,
  type JsonValue,
  MAX_CAPABILITIES,
  MAX_TOOL_DESCRIPTION,
  MAX_TOOLS,
  Manifest,
  type ManifestJson,
  type ManifestOptions,
  MEANINGS,
  MEDIA_INDICATOR,
  type Meaning,
  PAIRING_METHODS,
  type PairingMethod,
  PERSON_DETECTION,
  PROTOCOL,
  ProtocolError,
  RISKS,
  type Risk,
  SOFTWARE,
  type Software,
  SPEECH_ACTIVITY,
  TEXT_DISPLAY,
  TEXT_INPUT,
  TOOL_NAME,
  TOOLS,
  type ToolSpec,
  UPDATE,
  VIDEO_CAPTURE,
} from "./protocol.js";
export {
  CapabilityNotAllowed,
  LinkReplaced,
  type PairingSetup,
  type Provided,
  pairingMethods,
  providedCapabilities,
  type QrScanner,
  Satellite,
  type SatelliteOptions,
  type TextSetup,
} from "./satellite.js";
export {
  DEFAULT_VOLUME,
  type DeviceState,
  hashEnrollmentCode,
  LocalStorageTokenStore,
  type MaybePromise,
  MemoryTokenStore,
  type RefusedCodes,
  type StorageLike,
  type TokenStore,
} from "./tokens.js";
export { TOOL_TIMEOUT_MS, type Tool } from "./tools.js";
export { UPDATE_TRIAL_MS, type Updater } from "./update.js";
export { SDK_NAME, SDK_VERSION } from "./version.js";
export { VOLUME_STEP, VOLUME_TOOL } from "./volume.js";
export {
  type Detection,
  KEYWORDS_DELAY_MS,
  TRAINED_DELAY_MS,
  type VoiceActivity,
  type WakeEngines,
  type WakeModelFile,
  type WakeWord,
  type WakeWordRequest,
  wakeSpanMs,
  wakeWords,
} from "./wake.js";
export type { IceServer } from "./wire.js";
export * as wire from "./wire.js";
