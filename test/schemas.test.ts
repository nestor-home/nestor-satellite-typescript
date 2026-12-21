/** What the SDK sends and reads, against its copy of the protocol schemas. */

import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import {
  ATTENTIONS,
  AUDIO_CAPTURE,
  BEHAVIORS,
  capability,
  EXPRESSIONS,
  IDENTIFY,
  Manifest,
  MEANINGS,
  PAIRING_METHODS,
  PERSON_DETECTION,
  RISKS,
  TOOL_NAME,
  TOOLS,
  wire,
} from "../src/index.js";

const COPY = new URL("../schemas/", import.meta.url);

type Schema = Record<string, unknown> & { $id: string };
type Json = Record<string, unknown>;

function load(folder: URL): Record<string, Schema> {
  const names = readdirSync(folder).filter((n) => n.endsWith(".json"));
  return Object.fromEntries(names.map((n) => [n, JSON.parse(readFileSync(new URL(n, folder), "utf8")) as Schema]));
}

const schemas = load(COPY);
// `strictRequired` off: the server's schemas require a field in an `if`/`then` branch (a wake by word has its word).
const ajv = new Ajv2020({
  strict: true,
  strictTuples: false,
  strictRequired: false,
  allErrors: true,
});
ajv.addKeyword("x-protocol").addKeyword("x-direction");
addFormats.default(ajv);
for (const schema of Object.values(schemas)) ajv.addSchema(schema);

function validate(data: unknown, name: string): void {
  const schema = schemas[name];
  if (schema === undefined) throw new Error(`no schema ${name}`);
  const check = ajv.getSchema(schema.$id);
  if (check === undefined) throw new Error(`schema ${name} did not compile`);
  expect(check(JSON.parse(JSON.stringify(data))), ajv.errorsText(check.errors)).toBe(true);
}

const MANIFEST = new Manifest({ id: "enceinte-salon", model: "Raspberry Pi 4", room: "salon", brand: "raspberry" }, [
  capability(AUDIO_CAPTURE, { formats: ["opus/48000"] }),
  capability(PERSON_DETECTION, { rate_hz: 10 }),
  IDENTIFY,
]).withPairingMethods(["device_code.display", "enrollment.input", "enrollment.provisioning"]);

it("knows every value the core may send", () => {
  const field = (name: string, key: string) => {
    const envelope = schemas[name]?.properties as Record<string, { properties: Record<string, unknown> }> | undefined;
    return envelope?.payload?.properties[key];
  };
  expect(field("intent.behavior.json", "behavior")).toEqual({ enum: [...BEHAVIORS] });
  expect(field("intent.expression.json", "expression")).toEqual({ enum: [...EXPRESSIONS] });
  expect(field("intent.acknowledge.json", "meaning")).toEqual({ enum: [...MEANINGS] });
  expect(field("intent.attention.json", "attention")).toEqual({ enum: [...ATTENTIONS] });
  const manifest = schemas["manifest.json"]?.properties as Record<string, { items: Json }> | undefined;
  expect(manifest?.pairing_methods?.items).toEqual({ enum: [...PAIRING_METHODS] });
  const error = schemas["pairing.error.json"]?.properties as Record<string, unknown> | undefined;
  expect(error?.error).toEqual({ enum: [...wire.PAIRING_ERRORS] });
  expect(error?.reason).toEqual({ enum: [...wire.REFUSAL_REASONS] });
  expect(field("update.status.json", "state")).toEqual({ enum: [...wire.UPDATE_STATES] });
  expect(field("observation.wake.json", "by")).toEqual({ enum: [...wire.WAKE_BY] });
  expect(field("observation.wake_word.json", "engine")).toEqual({ enum: [...wire.WAKE_ENGINES] });
  const tools = (manifest?.tools?.items.properties ?? {}) as Json;
  expect(tools.risk).toEqual({ enum: [...RISKS] });
  expect(tools.name).toMatchObject({ pattern: TOOL_NAME.source });
  expect(field("observation.tool.result.json", "output")).toMatchObject({ maxLength: wire.MAX_TOOL_OUTPUT });
  expect(field("observation.tool.result.json", "error")).toMatchObject({ maxLength: wire.MAX_TOOL_ERROR });
  const model = field("intent.wake_word.json", "model") as { properties?: { format: unknown } };
  expect(model.properties?.format).toMatchObject({ pattern: wire.WAKE_MODEL_FORMAT.source });
  expect(field("intent.wake_word.json", "variants")).toMatchObject({ maxItems: wire.MAX_WAKE_VARIANTS });
  const ice = field("intent.ice.json", "servers") as { maxItems: number; items: { properties: { urls: Json } } };
  expect(ice.maxItems).toBe(wire.MAX_ICE_SERVERS);
  expect(ice.items.properties.urls).toMatchObject({
    maxItems: wire.MAX_ICE_URLS,
    items: { pattern: wire.ICE_URL.source, maxLength: wire.MAX_ICE_TEXT },
  });
  expect(field("welcome.json", "ice")).toEqual(ice);
});

it("knows every message type of the protocol", () => {
  expect(Object.keys(schemas).sort()).toEqual([
    "ack.json",
    "hello.json",
    "input.text.json",
    "intent.acknowledge.json",
    "intent.attention.json",
    "intent.beat.json",
    "intent.behavior.json",
    "intent.expression.json",
    "intent.ice.json",
    "intent.identify.json",
    "intent.listen.json",
    "intent.media.close.json",
    "intent.media.open.json",
    "intent.media.snapshot.json",
    "intent.sleep.json",
    "intent.text.json",
    "intent.tool.call.json",
    "intent.update.json",
    "intent.wake_word.json",
    "manifest.json",
    "media.snapshot.json",
    "observation.person.detected.json",
    "observation.speech.activity.json",
    "observation.tool.result.json",
    "observation.wake.cancelled.json",
    "observation.wake.json",
    "observation.wake_word.json",
    "pairing.enrollment.json",
    "pairing.error.json",
    "pairing.request.json",
    "pairing.state.json",
    "pairing.ticket.json",
    "update.status.json",
    "welcome.json",
  ]);
});

describe("what the SDK sends follows the schema", () => {
  it.each([
    ["hello", wire.hello(MANIFEST, "nst1_token")],
    [
      "hello without brand, a driver's own software",
      wire.hello(
        new Manifest({ id: "a", model: "m", room: "r" }, [], { software: { name: "my-satellite", version: "1.0.0" } }),
        "nst1_token",
      ),
    ],
    [
      "hello with tools",
      wire.hello(
        new Manifest({ id: "a", model: "m", room: "r" }, [TOOLS], {
          tools: [
            {
              name: "look_toward",
              description: "Turn the robot's head toward a direction of the room.",
              parameters: { type: "object", properties: { direction: { enum: ["left", "right"] } } },
              risk: "write",
            },
          ],
        }),
        "nst1_token",
      ),
    ],
    ["input.text", wire.textInput("Allume la lumière du salon")],
    ["ack", wire.ack("intent-1")],
    ["observation.person.detected", wire.personDetected(2, 0.75)],
    ["observation.speech.activity", wire.speechActivity(true)],
    ["observation.wake by word", wire.wake("word", "Hey Jarvis", 0.93)],
    ["observation.wake by hand", wire.wake("manual")],
    ["observation.wake to listen", wire.wake("listen")],
    ["observation.wake.cancelled", wire.wakeCancelled()],
    ["observation.wake_word by keywords", wire.wakeWord("Nestor", "keywords", null)],
    ["observation.wake_word without an engine", wire.wakeWord("Nestor", "none", null)],
    ["observation.wake_word with a long error", wire.wakeWord("Nestor", "keywords", "é".repeat(600))],
    ["observation.tool.result with its output", wire.toolResult("call-1", { output: "turned left" })],
    ["observation.tool.result with nothing to say", wire.toolResult("call-1", { output: "" })],
    ["observation.tool.result with a long output", wire.toolResult("call-1", { output: "é".repeat(9000) })],
    ["observation.tool.result with its error", wire.toolResult("call-1", { error: "x".repeat(600) })],
    ["update.status current", wire.updateStatus("current")],
    ["update.status available", wire.updateStatus("available", "0.6.0")],
    ["update.status failed", wire.updateStatus("failed", "0.6.0")],
    ["media.snapshot", wire.mediaSnapshot("intent-1", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]))],
  ])("%s", (_name, message) => {
    validate(message, `${message.type}.json`);
  });

  it.each([
    ["pairing.request.json", wire.pairingRequest(MANIFEST)],
    [
      "pairing.request.json",
      wire.pairingRequest(MANIFEST, wire.enrollmentProof("K7QF2M9X", "enrollment.provisioning")),
    ],
    ["pairing.enrollment.json", wire.enrollmentProof("K7QF2M9X", "enrollment.qr")],
  ])("%s", (name, body) => {
    validate(body, name);
  });
});

describe("what the schema allows the core to send, the SDK reads", () => {
  const at = "2026-10-30T12:00:00.123456+00:00";
  it.each([
    { type: "welcome", id: "m-1", at, payload: { device_id: "a", room: "salon", capabilities: ["audio.capture"] } },
    { type: "intent.behavior", id: "m-2", at, payload: { behavior: "speaking" } },
    { type: "intent.expression", id: "m-3", at, payload: { expression: "ahem", intensity: 0 } },
    { type: "intent.expression", id: "m-4", at: "2026-10-30T12:00:00Z", payload: { expression: "whisper" } },
    { type: "intent.beat", id: "m-5", at, payload: {} },
    { type: "intent.identify", id: "m-6", at, payload: {} },
    { type: "intent.text", id: "m-7", at, payload: { text: "Il est midi.", final: true } },
    { type: "intent.text", id: "m-8", at, payload: { text: "Je regarde." } },
    { type: "intent.update", id: "m-9", at, payload: { version: "0.6.0" } },
    { type: "welcome", id: "m-10", at, payload: { device_id: "a", room: "r", capabilities: [], voice: false } },
    { type: "intent.media.open", id: "m-11", at, payload: { session: "s", video: true, audio: true, max_s: 3600 } },
    { type: "intent.media.close", id: "m-12", at, payload: { session: "s" } },
    { type: "intent.media.snapshot", id: "m-13", at, payload: {} },
    { type: "intent.listen", id: "m-14", at, payload: {} },
    { type: "intent.sleep", id: "m-15", at, payload: { reason: "ended" } },
    { type: "intent.sleep", id: "m-16", at, payload: { reason: "no_speech" } },
    { type: "intent.sleep", id: "m-25", at, payload: { reason: "done" } },
    { type: "intent.attention", id: "m-26", at, payload: { attention: "glance" } },
    { type: "intent.attention", id: "m-27", at, payload: { attention: "conversation" } },
    { type: "intent.acknowledge", id: "m-19", at, payload: { meaning: "heard" } },
    { type: "intent.acknowledge", id: "m-23", at, payload: { meaning: "done" } },
    { type: "intent.acknowledge", id: "m-24", at, payload: { meaning: "failed" } },
    {
      type: "intent.tool.call",
      id: "m-20",
      at,
      payload: { call_id: "c-1", name: "look_toward", arguments: { direction: "left" } },
    },
    {
      type: "welcome",
      id: "m-17",
      at,
      payload: {
        device_id: "a",
        room: "r",
        capabilities: ["audio.capture"],
        wake: { word: "Nestor", variants: [], sensitivity: 0.5 },
      },
    },
    {
      type: "welcome",
      id: "m-21",
      at,
      payload: {
        device_id: "a",
        room: "r",
        capabilities: [],
        ice: [
          { urls: ["stun:turn.example.org:3478"] },
          { urls: ["turn:turn.example.org:3478?transport=udp"], username: "1760000000:a", credential: "c2Vj" },
        ],
      },
    },
    { type: "intent.ice", id: "m-22", at, payload: { servers: [] } },
    {
      type: "intent.wake_word",
      id: "m-18",
      at,
      payload: {
        word: "Richie",
        variants: ["Ritchie", "Richi"],
        sensitivity: 0.7,
        model: { sha256: "0".repeat(64), size: 1024, format: "livekit-v2" },
      },
    },
  ])("$type ($id)", (message) => {
    validate(message, `${message.type}.json`);
    expect(wire.parse(message).message?.type).toBe(message.type);
  });

  const expires_at = "2026-10-30T12:10:00+00:00";
  it.each([
    [
      "pairing.ticket.json",
      { pairing_id: "p-1", status: "pending", expires_at, device_code: "042917" },
      wire.parseTicket,
    ],
    ["pairing.ticket.json", { pairing_id: "p-1", status: "approved", expires_at }, wire.parseTicket],
    ["pairing.state.json", { status: "pending", identify: true }, wire.parseState],
    [
      "pairing.state.json",
      { status: "approved", token: "nst1_x", device_id: "a", room: "salon", capabilities: ["device.identify"] },
      wire.parseState,
    ],
    ["pairing.state.json", { status: "expired" }, wire.parseState],
    ["pairing.error.json", { error: "enrollment_refused", detail: "no", reason: "used" }, wire.parseError],
    ["pairing.error.json", { error: "too_many_attempts", detail: "wait", retry_after_s: 3 }, wire.parseError],
  ] as const)("%s %j", (name, body, read) => {
    validate(body, name);
    expect(read(body)).not.toBeNull();
  });
});
