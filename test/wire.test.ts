import { describe, expect, it } from "vitest";
import { Manifest, ProtocolError, wire } from "../src/index.js";

const AT = "2026-10-30T12:00:00.123456+00:00";
const of = (type: string, payload: unknown, extra: Record<string, unknown> = {}) => ({
  type,
  id: "m-1",
  at: AT,
  payload,
  ...extra,
});

const MODEL = { sha256: "a".repeat(64), size: 1, format: "livekit-v2" };
const TURN = "turn:turn.example.org:3478?transport=udp";

/** A valid `intent.wake_word` payload, with `changed` instead. */
const wakeSetting = (changed: Record<string, unknown>) => ({
  word: "N",
  variants: [],
  sensitivity: 0.5,
  model: MODEL,
  ...changed,
});

describe("what a satellite sends", () => {
  it("is an envelope with a fresh id and the current time", () => {
    const first = wire.ack("intent-1");
    const second = wire.ack("intent-1");
    expect(first).toMatchObject({ type: "ack", payload: { of: "intent-1" } });
    expect(first.id).toMatch(/^[0-9a-f]{32}$/);
    expect(first.id).not.toBe(second.id);
    expect(Math.abs(Date.parse(first.at) - Date.now())).toBeLessThan(1000);
  });

  it("carries the manifest and the token in hello", () => {
    const manifest = Manifest.of({ id: "a", model: "m", room: "r" }, "audio.capture");
    expect(wire.hello(manifest, "nst1_x").payload).toEqual({ manifest: manifest.toJSON(), token: "nst1_x" });
    expect(() => wire.hello(manifest, "")).toThrow(ProtocolError);
  });

  it("sends typed text of 1 to 4,000 characters, counted as the core counts them", () => {
    expect(wire.textInput("Allume la lumière").payload).toEqual({ text: "Allume la lumière" });
    expect(() => wire.textInput("")).toThrow(ProtocolError);
    expect(() => wire.textInput("a".repeat(4001))).toThrow(ProtocolError);
    expect(wire.textInput("🙂".repeat(4000)).payload.text).toHaveLength(8000); // 4,000 characters, 8,000 UTF-16 units
  });

  it("sends a still picture whole in base64, and refuses one the core would not take", () => {
    const picture = Uint8Array.from({ length: 100_001 }, (_, i) => (i * 7) % 256);
    expect(wire.mediaSnapshot("intent-1", picture).payload).toEqual({
      of: "intent-1",
      jpeg: Buffer.from(picture).toString("base64"),
    });
    expect(() => wire.mediaSnapshot("intent-1", new Uint8Array())).toThrow(ProtocolError);
    expect(() => wire.mediaSnapshot("intent-1", new Uint8Array(3_000_001))).toThrow(ProtocolError);
  });

  it("refuses observations that the core would reject", () => {
    expect(() => wire.personDetected(-1, 0.5)).toThrow(ProtocolError);
    expect(() => wire.personDetected(1.5, 0.5)).toThrow(ProtocolError);
    expect(() => wire.personDetected(1, 1.2)).toThrow(ProtocolError);
    expect(() => wire.personDetected(1, Number.NaN)).toThrow(ProtocolError);
    expect(wire.personDetected(0, 0).payload).toEqual({ count: 0, confidence: 0 });
  });

  it("says what woke the device: a word comes with its score, and only with a wake by word", () => {
    expect(wire.wake("word", "Hey Jarvis", 0.9).payload).toEqual({ by: "word", word: "Hey Jarvis", score: 0.9 });
    expect(wire.wake("manual").payload).toEqual({ by: "manual" });
    expect(() => wire.wake("word", "", 0.9)).toThrow(ProtocolError);
    expect(() => wire.wake("word", "é".repeat(65), 0.9)).toThrow(ProtocolError);
    expect(() => wire.wake("word", "Nestor", 1.2)).toThrow(ProtocolError);
    expect(() => (wire.wake as (by: string, word?: string) => unknown)("listen", "Nestor")).toThrow(ProtocolError);
  });
});

describe("reading the core", () => {
  it("reads a welcome and each intent", () => {
    expect(wire.parse(of("welcome", { device_id: "a", room: "salon", capabilities: ["audio.capture"] }))).toEqual({
      id: "m-1",
      message: {
        type: "welcome",
        deviceId: "a",
        room: "salon",
        capabilities: new Set(["audio.capture"]),
        voice: true,
        wake: null,
        ice: [],
      },
    });
    expect(
      wire.parse(of("welcome", { device_id: "a", room: "r", capabilities: [], voice: false })).message,
    ).toMatchObject({ voice: false });
    expect(wire.parse(of("intent.behavior", { behavior: "thinking" })).message).toEqual({
      type: "intent.behavior",
      behavior: "thinking",
    });
    expect(wire.parse(of("intent.expression", { expression: "sigh", intensity: 0.4 })).message).toEqual({
      type: "intent.expression",
      expression: "sigh",
      intensity: 0.4,
    });
    expect(wire.parse(of("intent.beat", {})).message).toEqual({ type: "intent.beat" });
    expect(wire.parse(of("intent.identify", {})).message).toEqual({ type: "intent.identify" });
    expect(wire.parse(of("intent.text", { text: "Je regarde.", final: false })).message).toEqual({
      type: "intent.text",
      text: "Je regarde.",
      final: false,
    });
    expect(
      wire.parse(of("intent.media.open", { session: "s-1", video: true, audio: false, max_s: 60 })).message,
    ).toEqual({ type: "intent.media.open", session: "s-1", video: true, audio: false, maxS: 60 });
    expect(wire.parse(of("intent.media.close", { session: "s-1" })).message).toEqual({
      type: "intent.media.close",
      session: "s-1",
    });
    expect(wire.parse(of("intent.media.snapshot", {})).message).toEqual({ type: "intent.media.snapshot" });
    expect(wire.parse(of("intent.attention", { attention: "conversation" })).message).toEqual({
      type: "intent.attention",
      attention: "conversation",
    });
    expect(wire.parse(of("intent.acknowledge", { meaning: "failed" })).message).toEqual({
      type: "intent.acknowledge",
      meaning: "failed",
    });
    const wake = { word: "Nestor", variants: [], sensitivity: 0.5 }; // no model: the field is absent
    expect(wire.parse(of("welcome", { device_id: "a", room: "r", capabilities: [], wake })).message).toMatchObject({
      wake,
    });
    // A format is free text: one this SDK has never heard of is read all the same.
    const model = { sha256: "a".repeat(64), size: 210_000, format: "my-own.v3" };
    const setting = { word: "Richie", variants: ["Ritchie", "Richi"], sensitivity: 0.8, model };
    expect(wire.parse(of("intent.wake_word", setting)).message).toEqual({ type: "intent.wake_word", ...setting });
    const stun = { urls: ["stun:turn.example.org:3478"] };
    const turn = {
      urls: [TURN, "turns:turn.example.org:5349?transport=tcp"],
      username: "1760000000:salon",
      credential: "c2Vj",
    };
    expect(
      wire.parse(of("welcome", { device_id: "a", room: "r", capabilities: [], ice: [stun, turn] })).message,
    ).toMatchObject({
      ice: [stun, turn],
    });
    expect(wire.parse(of("intent.ice", { servers: [turn] })).message).toEqual({ type: "intent.ice", servers: [turn] });
    expect(wire.parse(of("intent.ice", { servers: [] })).message).toEqual({ type: "intent.ice", servers: [] });
  });

  it("takes the assistant's words as the last of their turn when the core does not say", () => {
    expect(wire.parse(of("intent.text", { text: "Il est midi." })).message).toMatchObject({ final: true });
  });

  it("gives an expression its full intensity when the core does not say", () => {
    expect(wire.parse(of("intent.expression", { expression: "joy" })).message).toMatchObject({ intensity: 1 });
  });

  it("puts the device to sleep on any intent.sleep, a reason it does not know or none included", () => {
    for (const payload of [{ reason: "ended" }, { reason: "bored", extra: 1 }, {}]) {
      expect(wire.parse(of("intent.sleep", payload)).message).toEqual({ type: "intent.sleep" });
    }
  });

  it("ignores a message type it does not know, so that a newer core does not break it", () => {
    expect(wire.parse(of("intent.dance", { style: "waltz" }))).toEqual({ id: "m-1", message: null });
  });

  it.each([
    ["not an object", "hello"],
    ["no payload", { type: "intent.beat", id: "m-1", at: AT }],
    ["an extra envelope field", of("intent.beat", {}, { extra: 1 })],
    ["an empty id", { ...of("intent.beat", {}), id: "" }],
    ["a long id", { ...of("intent.beat", {}), id: "x".repeat(65) }],
    ["a time that is not ISO 8601", { ...of("intent.beat", {}), at: "yesterday" }],
    ["a payload that is a list", of("intent.beat", [])],
    ["an unknown behavior", of("intent.behavior", { behavior: "dancing" })],
    ["a missing behavior", of("intent.behavior", {})],
    ["an extra payload field", of("intent.behavior", { behavior: "idle", speed: 2 })],
    ["an intensity out of range", of("intent.expression", { expression: "joy", intensity: 2 })],
    ["an intensity that is a string", of("intent.expression", { expression: "joy", intensity: "1" })],
    ["capabilities that are not strings", of("welcome", { device_id: "a", room: "r", capabilities: [1] })],
    ["a welcome without its room", of("welcome", { device_id: "a", capabilities: [] })],
    ["an identify with a payload", of("intent.identify", { seconds: 3 })],
    ["an acknowledgement without its meaning", of("intent.acknowledge", {})],
    ["an unknown meaning", of("intent.acknowledge", { meaning: "maybe" })],
    ["an extra acknowledgement field", of("intent.acknowledge", { meaning: "done", loud: true })],
    ["an attention without its level", of("intent.attention", {})],
    ["an unknown attention", of("intent.attention", { attention: "stare" })],
    ["empty text", of("intent.text", { text: "" })],
    ["text too long", of("intent.text", { text: "a".repeat(16_001) })],
    ["a final that is not a boolean", of("intent.text", { text: "ok", final: "yes" })],
    ["a voice that is not a boolean", of("welcome", { device_id: "a", room: "r", capabilities: [], voice: 1 })],
    ["a session without max_s", of("intent.media.open", { session: "s", video: true, audio: false })],
    [
      "a session longer than an hour",
      of("intent.media.open", { session: "s", video: true, audio: false, max_s: 3601 }),
    ],
    ["a session of no seconds", of("intent.media.open", { session: "s", video: true, audio: false, max_s: 0 })],
    ["video that is not a boolean", of("intent.media.open", { session: "s", video: 1, audio: false, max_s: 9 })],
    ["an empty session", of("intent.media.close", { session: "" })],
    ["a snapshot with a payload", of("intent.media.snapshot", { size: 2 })],
    ["a listen with a payload", of("intent.listen", { seconds: 3 })],
    ["a wake word without its variants", of("intent.wake_word", { word: "N", sensitivity: 0.5 })],
    ["a model that is null rather than absent", of("intent.wake_word", wakeSetting({ model: null }))],
    ["an empty wake word", of("intent.wake_word", wakeSetting({ word: "" }))],
    ["an empty variant", of("intent.wake_word", wakeSetting({ variants: [""] }))],
    ["the same variant twice", of("intent.wake_word", wakeSetting({ variants: ["Richi", "Richi"] }))],
    ["eleven variants", of("intent.wake_word", wakeSetting({ variants: [..."abcdefghijk"] }))],
    ["a sensitivity above 1", of("intent.wake_word", wakeSetting({ sensitivity: 1.5 }))],
    ["a sensitivity that is a string", of("intent.wake_word", wakeSetting({ sensitivity: "0.5" }))],
    [
      "a model digest in uppercase",
      of("intent.wake_word", wakeSetting({ model: { ...MODEL, sha256: "A".repeat(64) } })),
    ],
    ["a model of no bytes", of("intent.wake_word", wakeSetting({ model: { ...MODEL, size: 0 } }))],
    ["a model format in uppercase", of("intent.wake_word", wakeSetting({ model: { ...MODEL, format: "LiveKit" } }))],
    [
      "a model format of 65 characters",
      of("intent.wake_word", wakeSetting({ model: { ...MODEL, format: "a".repeat(65) } })),
    ],
    [
      "a welcome whose wake word is not an object",
      of("welcome", { device_id: "a", room: "r", capabilities: [], wake: "N" }),
    ],
    [
      "ICE servers that are null rather than absent",
      of("welcome", { device_id: "a", room: "r", capabilities: [], ice: null }),
    ],
    ["a username without its credential", of("intent.ice", { servers: [{ urls: [TURN], username: "u" }] })],
    ["a credential without its username", of("intent.ice", { servers: [{ urls: [TURN], credential: "c" }] })],
    ["a TURN server without credentials", of("intent.ice", { servers: [{ urls: [TURN] }] })],
    [
      "a STUN server with credentials",
      of("intent.ice", { servers: [{ urls: ["stun:h:3478"], username: "u", credential: "c" }] }),
    ],
    [
      "a STUN and a TLS TURN address without credentials",
      of("welcome", { device_id: "a", room: "r", capabilities: [], ice: [{ urls: ["stun:h:3478", "turns:h:5349"] }] }),
    ],
    ["an ICE server without URLs", of("intent.ice", { servers: [{ urls: [] }] })],
    [
      "an ICE URL that is neither STUN nor TURN",
      of("intent.ice", { servers: [{ urls: ["https://turn.example.org"] }] }),
    ],
    ["an ICE URL with nothing after its scheme", of("intent.ice", { servers: [{ urls: ["stun:"] }] })],
    ["an ICE URL with a space", of("intent.ice", { servers: [{ urls: ["turn:turn.example.org 3478"] }] })],
    ["an empty credential", of("intent.ice", { servers: [{ urls: [TURN], username: "u", credential: "" }] })],
    ["nine URLs on one server", of("intent.ice", { servers: [{ urls: Array(9).fill(TURN) }] })],
    ["five ICE servers", of("intent.ice", { servers: Array(5).fill({ urls: [TURN] }) })],
    ["ICE servers outside their list", of("intent.ice", { urls: [TURN] })],
  ])("refuses a known message with %s", (_case, data) => {
    expect(() => wire.parse(data)).toThrow(ProtocolError);
  });
});

describe("reading the pairing endpoints", () => {
  it("reads a ticket, with the device code when pending", () => {
    const ticket = { pairing_id: "p-1", status: "pending", expires_at: AT, device_code: "042917" };
    expect(wire.parseTicket(ticket)).toEqual({
      pairingId: "p-1",
      status: "pending",
      expiresAt: AT,
      deviceCode: "042917",
    });
    expect(wire.parseTicket({ ...ticket, status: "approved", device_code: undefined }).deviceCode).toBeNull();
  });

  it("reads a state, its token and whether to identify", () => {
    expect(wire.parseState({ status: "pending", identify: true })).toMatchObject({ status: "pending", identify: true });
    expect(
      wire.parseState({ status: "approved", token: "nst1_x", device_id: "a", room: "r", capabilities: [] }),
    ).toEqual({
      status: "approved",
      token: "nst1_x",
      deviceId: "a",
      room: "r",
      capabilities: new Set(),
      identify: false,
    });
  });

  it.each([
    ["a ticket without its id", () => wire.parseTicket({ status: "pending", expires_at: AT })],
    [
      "a device code of 5 digits",
      () => wire.parseTicket({ pairing_id: "p", status: "pending", expires_at: AT, device_code: "04291" }),
    ],
    ["an unknown status", () => wire.parseState({ status: "lost" })],
    ["identify false", () => wire.parseState({ status: "pending", identify: false })],
    ["an empty token", () => wire.parseState({ status: "approved", token: "" })],
  ])("refuses %s", (_case, read) => {
    expect(read).toThrow(ProtocolError);
  });

  it("reads an error answer, and tells a stranger's page apart", () => {
    expect(wire.parseError({ error: "enrollment_refused", detail: "no", reason: "expired" })).toEqual({
      error: "enrollment_refused",
      detail: "no",
      reason: "expired",
      retryAfterS: null,
    });
    expect(wire.parseError({ detail: "Bad Gateway" })).toBeNull();
    expect(wire.parseError("<html>")).toBeNull();
  });
});
