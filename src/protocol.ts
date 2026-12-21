/**
 * The values of the satellite protocol `nestor.satellite/1`: a device, what it can do, how it can
 * be paired, and the intents it receives. They mirror the JSON Schemas shipped in `schemas/`,
 * published by the server.
 */

import { SDK_NAME, SDK_VERSION } from "./version.js";

export const PROTOCOL = "nestor.satellite/1";

// Capabilities the core knows today; a driver may declare others (`family.feature`).
export const AUDIO_CAPTURE = "audio.capture";
export const AUDIO_PLAYBACK = "audio.playback";
export const EXPRESSION = "expression.emotion";
export const HEAD_MOTION = "motion.head";
/** The device can make itself noticed (blink, wiggle, chime) so a person tells it apart. */
export const IDENTIFY = "device.identify";
export const PERSON_DETECTION = "vision.person_detection";
export const SPEECH_ACTIVITY = "audio.speech_activity";
/**
 * The device can install a newer version of its own software, on a person's request
 * (`update.status`, `intent.update`). Declared by giving the satellite an `Updater`.
 */
export const UPDATE = "device.update";
/** The device sends what a person typed (`input.text`). */
export const TEXT_INPUT = "text.input";
/** The device shows the assistant's words (`intent.text`). */
export const TEXT_DISPLAY = "text.display";
/** The device films, only in a session a person opened (`intent.media.open`). Declared by giving it a `camera`. */
export const VIDEO_CAPTURE = "video.capture";
/** The device shows that a session is open (a light, a screen). Declared by giving it `onMedia`. */
export const MEDIA_INDICATOR = "media.indicator";
/**
 * The device offers tools of its own to the assistant, in the conversations held through it
 * (`intent.tool.call`, `observation.tool.result`). Declared by giving the satellite `tools`.
 */
export const TOOLS = "device.tools";
/**
 * The device shows what the assistant makes of a turn without a word (`intent.acknowledge`): a short sound of the
 * bundled voice on a speaker, a gesture from a body that expresses. Declared by the satellite itself when it has either.
 */
export const ACKNOWLEDGE = "device.acknowledge";

export const MAX_CAPABILITIES = 32;
/** At most this many tools in a manifest. */
export const MAX_TOOLS = 20;
/** A tool's name: lowercase, digits and `_`, starting with a letter, 1 to 48 characters. */
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
/** A tool's description, for the model: 1 to 500 characters. */
export const MAX_TOOL_DESCRIPTION = 500;
/** Characters of a software name or version. */
export const MAX_SOFTWARE = 64;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CAPABILITY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** The assistant's attitude, shown until the next one. */
export const BEHAVIORS = ["idle", "listening", "thinking", "speaking"] as const;
export type Behavior = (typeof BEHAVIORS)[number];

/**
 * What an `intent.acknowledge` shows, without a word: `heard`, the turn was heard and the assistant is at work on it
 * (again when its first words are slow); `done`, a quick action was done and nothing is said of it; `failed`, the
 * assistant could not answer and no words will come.
 */
export const MEANINGS = ["heard", "done", "failed"] as const;
export type Meaning = (typeof MEANINGS)[number];

/**
 * How far the device turns to the person since it woke: `glance` on every wake (a light, quick sign: woke for one
 * request, ready to sleep again), then `conversation` once the exchange goes on (full attention: head up, following
 * the person), until it sleeps.
 */
export const ATTENTIONS = ["glance", "conversation"] as const;
export type Attention = (typeof ATTENTIONS)[number];

/** Expressions the core may ask for, as the matching audio is played. */
export const EXPRESSIONS = ["joy", "sigh", "thoughtful", "whisper", "excited", "ahem"] as const;
export type Expression = (typeof EXPRESSIONS)[number];

/**
 * How a person can pair a device: it shows or says a device code that the person types in the admin
 * (`device_code.*`), or it receives an enrollment code made in the admin (`enrollment.*`): typed on
 * the device, set in its configuration, or scanned as a QR code.
 */
export const PAIRING_METHODS = [
  "device_code.display",
  "device_code.speech",
  "enrollment.input",
  "enrollment.provisioning",
  "enrollment.qr",
] as const;
export type PairingMethod = (typeof PAIRING_METHODS)[number];

/** The methods that bring an enrollment code to the device. */
export const ENROLLMENT_METHODS = ["enrollment.input", "enrollment.provisioning", "enrollment.qr"] as const;
export type EnrollmentMethod = (typeof ENROLLMENT_METHODS)[number];

/** What a tool does to the world: only reads it, or changes it (the core may ask a person to confirm). */
export const RISKS = ["read", "write"] as const;
export type Risk = (typeof RISKS)[number];

/** Something that does not follow `nestor.satellite/1`. */
export class ProtocolError extends Error {
  override name = "ProtocolError";
}

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface DeviceInit {
  /** A lowercase slug (a-z, 0-9, `-`, `_`): it ends up in addresses. */
  readonly id: string;
  /** Free text, 1 to 64 characters (`raspberry-pi-4`, `Reachy Mini`). */
  readonly model: string;
  /** A lowercase slug: `salon`, `cuisine`… */
  readonly room: string;
  /** Its maker, as a slug (`pollen-robotics`); optional. */
  readonly brand?: string | undefined;
}

export class Device implements DeviceInit {
  readonly id: string;
  readonly model: string;
  readonly room: string;
  readonly brand: string | undefined;

  constructor(init: DeviceInit) {
    for (const [name, value] of [
      ["id", init.id],
      ["room", init.room],
    ] as const) {
      if (typeof value !== "string" || !SLUG.test(value)) {
        throw new ProtocolError(`device ${name} ${JSON.stringify(value)} must be a lowercase slug (a-z, 0-9, - and _)`);
      }
    }
    if (typeof init.model !== "string" || init.model.length === 0 || init.model.length > 64) {
      throw new ProtocolError("device model must be 1 to 64 characters");
    }
    if (init.brand !== undefined && (typeof init.brand !== "string" || !SLUG.test(init.brand))) {
      throw new ProtocolError(`device brand ${JSON.stringify(init.brand)} must be a lowercase slug`);
    }
    this.id = init.id;
    this.model = init.model;
    this.room = init.room;
    this.brand = init.brand;
  }
}

/** A capability the device claims, with its own parameters (`{formats: ["opus/48000"]}`). */
export interface Capability {
  readonly name: string;
  readonly params: Readonly<Record<string, JsonValue>>;
}

export function capability(name: string, params: Readonly<Record<string, JsonValue>> = {}): Capability {
  if (typeof name !== "string" || !CAPABILITY.test(name) || "name" in params) {
    throw new ProtocolError(`invalid capability ${JSON.stringify(name)}: expected 'family.feature'`);
  }
  return Object.freeze({ name, params: Object.freeze({ ...params }) });
}

/**
 * The software a device runs, as its package is named where it is installed from
 * (`@nestor-home/satellite` `0.5.0`, or the driver's own package). A device that updates itself
 * installs newer versions of this package.
 */
export interface Software {
  readonly name: string;
  readonly version: string;
}

/** This SDK: the software a device declares unless its driver names its own. */
export const SOFTWARE: Software = Object.freeze({ name: SDK_NAME, version: SDK_VERSION });

/** A tool the device offers, as the manifest declares it. */
export interface ToolSpec {
  /** Matches `TOOL_NAME`; the core offers it to the model as `device_<name>`. */
  readonly name: string;
  /** What it does and when to use it, in English, for the model: 1 to 500 characters. */
  readonly description: string;
  /** Its arguments, as the JSON Schema of an object: `{"type": "object", "properties": …}`. */
  readonly parameters: { readonly [key: string]: JsonValue };
  readonly risk: Risk;
}

/** The tools declared, checked: names unique and well formed, descriptions bounded, parameters an object schema. */
function checkTools(tools: readonly ToolSpec[]): readonly ToolSpec[] {
  if (tools.length > MAX_TOOLS) throw new ProtocolError(`at most ${MAX_TOOLS} tools`);
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
    throw new ProtocolError("a tool is declared twice");
  return Object.freeze(
    tools.map(({ name, description, parameters, risk }) => {
      if (typeof name !== "string" || !TOOL_NAME.test(name)) {
        throw new ProtocolError(`tool name ${JSON.stringify(name)} must match ${TOOL_NAME.source}`);
      }
      const length = typeof description === "string" ? [...description].length : 0;
      if (length === 0 || length > MAX_TOOL_DESCRIPTION) {
        throw new ProtocolError(`tool ${name}: a description holds 1 to ${MAX_TOOL_DESCRIPTION} characters`);
      }
      if (typeof parameters !== "object" || parameters === null || parameters.type !== "object") {
        throw new ProtocolError(`tool ${name}: parameters is the JSON Schema of an object ({"type": "object", …})`);
      }
      if (!RISKS.includes(risk)) throw new ProtocolError(`tool ${name}: risk is one of ${RISKS.join(", ")}`);
      return Object.freeze({ name, description, parameters, risk });
    }),
  );
}

export interface ManifestJson {
  readonly protocol: typeof PROTOCOL;
  readonly device: { readonly id: string; readonly model: string; readonly room: string; readonly brand?: string };
  readonly capabilities: readonly { readonly name: string; readonly [param: string]: JsonValue }[];
  readonly pairing_methods: readonly PairingMethod[];
  readonly software: Software;
  /** Absent when the device offers none. */
  readonly tools?: readonly ToolSpec[];
}

export interface ManifestOptions {
  /** What the device runs: this SDK by default; a driver published as its own package names it. */
  readonly software?: Software;
  /**
   * How a person can pair it (`enrollment.provisioning` by default). A `Satellite` sets them from
   * what its driver provides.
   */
  readonly pairingMethods?: readonly PairingMethod[];
  /** The tools it offers (`device.tools`); none by default. A `Satellite` sets them from its `tools`. */
  readonly tools?: readonly ToolSpec[];
}

/** What a device says about itself when it pairs and when it connects. */
export class Manifest {
  readonly device: Device;
  readonly capabilities: readonly Capability[];
  readonly software: Software;
  readonly pairingMethods: readonly PairingMethod[];
  readonly tools: readonly ToolSpec[];

  constructor(
    device: Device | DeviceInit,
    capabilities: readonly (Capability | string)[] = [],
    options: ManifestOptions = {},
  ) {
    const { software = SOFTWARE, pairingMethods = ["enrollment.provisioning"], tools = [] } = options;
    this.device = device instanceof Device ? device : new Device(device);
    this.capabilities = Object.freeze(capabilities.map((c) => (typeof c === "string" ? capability(c) : c)));
    if (this.capabilities.length > MAX_CAPABILITIES) {
      throw new ProtocolError(`at most ${MAX_CAPABILITIES} capabilities`);
    }
    if (new Set(this.capabilities.map((c) => c.name)).size !== this.capabilities.length) {
      throw new ProtocolError("a capability is declared twice");
    }
    for (const value of [software.name, software.version]) {
      if (typeof value !== "string" || value.length === 0 || value.length > MAX_SOFTWARE) {
        throw new ProtocolError(`software name and version must be 1 to ${MAX_SOFTWARE} characters`);
      }
    }
    this.software = Object.freeze({ name: software.name, version: software.version });
    if (pairingMethods.length === 0 || new Set(pairingMethods).size !== pairingMethods.length) {
      throw new ProtocolError("a device supports at least one pairing method, each listed once");
    }
    for (const method of pairingMethods) {
      if (!PAIRING_METHODS.includes(method)) {
        throw new ProtocolError(
          `unknown pairing method ${JSON.stringify(method)}: one of ${PAIRING_METHODS.join(", ")}`,
        );
      }
    }
    this.pairingMethods = Object.freeze([...pairingMethods]);
    this.tools = checkTools(tools);
    if (this.tools.length > 0 && !this.has(TOOLS)) throw new ProtocolError(`tools are declared with ${TOOLS}`);
  }

  static of(device: Device | DeviceInit, ...names: string[]): Manifest {
    return new Manifest(device, names);
  }

  /** The same manifest with other pairing methods. */
  withPairingMethods(methods: readonly PairingMethod[]): Manifest {
    return new Manifest(this.device, this.capabilities, {
      software: this.software,
      pairingMethods: methods,
      tools: this.tools,
    });
  }

  /** The declared capability names. */
  get names(): ReadonlySet<string> {
    return new Set(this.capabilities.map((c) => c.name));
  }

  has(name: string): boolean {
    return this.capabilities.some((c) => c.name === name);
  }

  toJSON(): ManifestJson {
    const { id, model, room, brand } = this.device;
    return {
      protocol: PROTOCOL,
      device: brand === undefined ? { id, model, room } : { id, model, room, brand },
      capabilities: this.capabilities.map((c) => ({ name: c.name, ...c.params })),
      pairing_methods: [...this.pairingMethods],
      software: { name: this.software.name, version: this.software.version },
      ...(this.tools.length === 0 ? {} : { tools: this.tools.map((tool) => ({ ...tool })) }),
    };
  }
}
