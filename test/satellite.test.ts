/** A satellite's life against a fake core: pairing, the link and its welcome, text, acks, identify, observations, audio. */

import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACKNOWLEDGE,
  AUDIO_CAPTURE,
  AUDIO_PLAYBACK,
  type Body,
  CapabilityNotAllowed,
  EXPRESSION,
  IDENTIFY,
  LinkReplaced,
  type Logger,
  Manifest,
  MemoryTokenStore,
  PairingError,
  PERSON_DETECTION,
  ProtocolError,
  pairingMethods,
  providedCapabilities,
  type QrScanner,
  Satellite,
  type SatelliteOptions,
  SPEECH_ACTIVITY,
  TEXT_DISPLAY,
  TEXT_INPUT,
  TOOLS,
  type Tool,
  UPDATE,
  type Updater,
  VOLUME_TOOL,
  type VoiceActivity,
  type WakeWord,
  type WakeWordRequest,
  wakeWords,
} from "../src/index.js";
import { FileTokenStore, nodeVoice, RecordingSink } from "../src/node/index.js";
import { type AudioSession, FakeVoice } from "./support/audio.js";
import { type CoreLink, FakeCore, message, until } from "./support/core.js";
import { bundledSound, RecordingSpeaker } from "./support/voice.js";

const DEVICE = { id: "capteur-entree", model: "esp32", room: "entree" };
const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {} };
/** Hears speech in every frame: a wake word needs a voice activity. */
const SPEAKING: VoiceActivity = { speech: () => true };

interface Running {
  core: FakeCore<AudioSession>;
  satellite: Satellite;
  tokens: MemoryTokenStore;
  codes: string[];
  stop: () => Promise<void>;
  done: Promise<void>;
}

let running: Running | null = null;

afterEach(async () => {
  await running?.stop();
  running = null;
});

async function start(
  capabilities: string[],
  options: Partial<SatelliteOptions> = {},
  core?: FakeCore<AudioSession>,
): Promise<Running> {
  const fake = core ?? (await FakeCore.start<AudioSession>());
  const tokens = (options.tokens as MemoryTokenStore | undefined) ?? new MemoryTokenStore();
  const codes: string[] = [];
  const satellite = new Satellite({
    core: `${fake.url}/`,
    manifest: Manifest.of(DEVICE, ...capabilities),
    tokens,
    pairing: { display: (code) => void (code === null || codes.push(code)), pollMs: 5 },
    backoffMs: [5, 20],
    logger: silent,
    ...options,
  });
  const stopping = new AbortController();
  const done = satellite.run(stopping.signal);
  done.catch(() => {}); // tests that expect a rejection await it themselves
  running = {
    core: fake,
    satellite,
    tokens,
    codes,
    done,
    stop: async () => {
      stopping.abort();
      await done.catch(() => {});
      await fake.stop();
    },
  };
  return running;
}

/** A core whose audio offers the voice answers, and that voice. */
async function voiced(options: ConstructorParameters<typeof FakeVoice>[0] = {}) {
  const voice = new FakeVoice(options);
  const core = await FakeCore.start<AudioSession>({ voice });
  return { voice, core };
}

/** The core's part of a link: answer its hello with a welcome. */
async function greet(core: FakeCore<AudioSession>, allowed: string[]): Promise<CoreLink> {
  const link = await core.links.next();
  link.welcome(allowed);
  return link;
}

describe("a satellite", () => {
  it("pairs once, opens its link with its token and says hello with its manifest", async () => {
    const { core, codes, tokens, satellite } = await start([PERSON_DETECTION]);
    const link = await greet(core, [PERSON_DETECTION]);
    const manifest = Manifest.of(DEVICE, PERSON_DETECTION).withPairingMethods([
      "device_code.display",
      "enrollment.provisioning",
    ]);
    expect(link.hello).toMatchObject({
      type: "hello",
      payload: { manifest: manifest.toJSON(), token: "nst1_token-1" },
    });
    expect(core.pairRequests).toEqual([{ manifest: manifest.toJSON() }]);
    expect(codes).toEqual(["042137"]);
    expect(tokens.load(core.url, DEVICE.id)).toBe("nst1_token-1");
    await until(() => satellite.connected);
    expect([...(satellite.welcome?.capabilities ?? [])]).toEqual([PERSON_DETECTION]);
  });

  it("carries out intents and acknowledges each by id; the body hears when the link is up", async () => {
    const calls: unknown[] = [];
    const body: Body = {
      behavior: (b) => calls.push(b),
      expression: (e, i) => calls.push([e, i]),
      connected: (up) => calls.push(up ? "up" : "down"),
    };
    const { core, satellite } = await start([EXPRESSION], { body });
    const link = await greet(core, [EXPRESSION]);
    await until(() => satellite.connected);
    link.send(message("intent.behavior", { behavior: "speaking" }, "i-1"));
    link.send(message("intent.expression", { expression: "joy", intensity: 0.8 }, "i-2"));
    const acks = [await link.nextOfType("ack"), await link.nextOfType("ack")];
    expect(acks.map((a) => (a.payload as { of: string }).of)).toEqual(["i-1", "i-2"]);
    expect(calls).toEqual(["up", "speaking", ["joy", 0.8]]);
    link.close(1001);
    await until(() => calls.includes("down"));
  });

  it("reconnects with the same token when the core stops or the link drops", async () => {
    const { core, codes, satellite } = await start([]);
    const first = await greet(core, []);
    first.close(1001);
    const second = await greet(core, []);
    second.drop();
    const third = await core.links.next();
    expect(third.hello.type).toBe("hello");
    expect(codes).toHaveLength(1);
    expect(core.pairRequests).toHaveLength(1);
    expect(satellite.connections).toBe(3);
  });

  it("forgets a refused token and pairs again", async () => {
    const tokens = new MemoryTokenStore();
    const core = await FakeCore.start<AudioSession>();
    tokens.save(core.url, DEVICE.id, "nst1_from-another-life");
    const { codes } = await start([], { tokens }, core);
    await greet(core, []);
    expect(core.refusedLinks).toEqual([4401]);
    expect(codes).toHaveLength(1);
    expect(tokens.load(core.url, DEVICE.id)).toBe("nst1_token-1");
  });

  it("pairs again when the household revokes it while it is linked", async () => {
    const { core, codes } = await start([]);
    const first = await greet(core, []);
    core.revoke(DEVICE.id);
    first.close(1001);
    const second = await greet(core, []);
    expect(codes).toHaveLength(2);
    expect((second.hello.payload as { token: string }).token).toBe("nst1_token-2");
  });

  it("stops when a newer link of the same device replaces its own", async () => {
    const body = { connected: vi.fn() };
    const { core, done, satellite } = await start([], { body });
    const link = await greet(core, []);
    await until(() => satellite.connected);
    link.close(4409);
    await expect(done).rejects.toBeInstanceOf(LinkReplaced);
    expect(body.connected).toHaveBeenLastCalledWith(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(core.links.pending).toHaveLength(0);
    expect(satellite.connections).toBe(1);
  });

  it("says why it stops when replaced, in its language", async () => {
    const { core, done } = await start([], { locale: "fr" });
    (await greet(core, [])).close(4409);
    await expect(done).rejects.toThrow(/reconnecté à Nestor ailleurs/);
  });

  it("reconnects after a link closed as off-contract", async () => {
    const { core } = await start([]);
    (await greet(core, [])).close(4400);
    expect((await core.links.next()).hello.type).toBe("hello");
  });

  it("drops a link that is never welcomed, and tries again", async () => {
    const { core } = await start([], { welcomeTimeoutMs: 30 });
    const mute = await core.links.next(); // hello, never answered
    await until(() => mute.closed);
    expect((await core.links.next()).hello.type).toBe("hello");
  });

  it("keeps trying a core that is down, backing off, until stopped", async () => {
    const core = await FakeCore.start<AudioSession>();
    core.failWith = 503;
    const warn = vi.fn();
    const run = await start([], { logger: { ...silent, warn } }, core);
    await until(() => warn.mock.calls.length >= 3);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("503"));
    core.failWith = null;
    expect((await core.links.next()).hello.type).toBe("hello");
    expect(run.codes).toHaveLength(1);
  });

  it("stops cleanly while it waits for the pairing code to be confirmed", async () => {
    const core = await FakeCore.start<AudioSession>({ pendingPolls: 1_000_000 });
    const run = await start([], {}, core);
    await until(() => run.codes.length === 1);
    await run.stop();
    running = null;
    await expect(run.done).resolves.toBeUndefined();
  });

  it("stops cleanly while it is linked, closing its link", async () => {
    const run = await start([]);
    const link = await greet(run.core, []);
    await until(() => run.satellite.connected);
    await run.stop();
    running = null;
    await expect(run.done).resolves.toBeUndefined();
    expect(run.satellite.connected).toBe(false);
    await until(() => link.closed);
  });

  it("cannot run twice at once", async () => {
    const { satellite } = await start([]);
    await expect(satellite.run()).rejects.toThrow(/already running/);
  });
});

describe("in writing", () => {
  it("declares text.display for a display callback and text.input when it takes typed text", () => {
    const names = (text: SatelliteOptions["text"]) =>
      new Satellite({
        core: "http://c",
        manifest: Manifest.of(DEVICE),
        tokens: new MemoryTokenStore(),
        ...(text === undefined ? {} : { text }),
      }).manifest.names;
    expect([...names(undefined)]).toEqual([]);
    expect([...names({ display: () => {} })]).toEqual([TEXT_DISPLAY]);
    expect([...names({ display: () => {}, input: true })]).toEqual([TEXT_INPUT, TEXT_DISPLAY]);
  });

  it("refuses a text capability declared without what it needs", () => {
    const options = { core: "http://c", tokens: new MemoryTokenStore() };
    expect(() => new Satellite({ ...options, manifest: Manifest.of(DEVICE, TEXT_DISPLAY) })).toThrow(/text.display/);
    expect(() => new Satellite({ ...options, manifest: Manifest.of(DEVICE, TEXT_INPUT) })).toThrow(/text.input/);
  });

  it("sends what a person typed, and shows the assistant's words in order, acknowledged", async () => {
    const shown: [string, boolean][] = [];
    const text = { input: true, display: (words: string, final: boolean) => void shown.push([words, final]) };
    const { core, satellite } = await start([], { text });
    const link = await greet(core, [TEXT_INPUT, TEXT_DISPLAY]);
    await until(() => satellite.connected);
    expect(satellite.sendText("Quelle heure est-il ?")).toBe(true);
    expect(await link.nextOfType("input.text")).toMatchObject({ payload: { text: "Quelle heure est-il ?" } });
    link.send(message("intent.text", { text: "Je regarde.", final: false }, "t-1"));
    link.send(message("intent.text", { text: "Il est midi." }, "t-2"));
    const acks = [await link.nextOfType("ack"), await link.nextOfType("ack")];
    expect(acks.map((a) => (a.payload as { of: string }).of)).toEqual(["t-1", "t-2"]);
    expect(shown).toEqual([
      ["Je regarde.", false],
      ["Il est midi.", true],
    ]);
  });

  it("is not sent while the link is down, nor when typed text is not allowed, nor empty", async () => {
    const satellite = new Satellite({
      core: "http://127.0.0.1:9",
      manifest: Manifest.of(DEVICE),
      tokens: new MemoryTokenStore(),
      text: { input: true },
    });
    expect(satellite.sendText("bonjour")).toBe(false);
    expect(() => satellite.sendText("")).toThrow(ProtocolError);
    const { core, satellite: linked } = await start([], { text: { input: true } });
    await greet(core, []);
    await until(() => linked.connected);
    expect(() => linked.sendText("bonjour")).toThrow(CapabilityNotAllowed);
  });

  it("needs no voice at all: a text-only device pairs, links and never offers audio", async () => {
    const shown: string[] = [];
    const { core, satellite } = await start([], { text: { input: true, display: (t) => void shown.push(t) } });
    const link = await greet(core, [TEXT_INPUT, TEXT_DISPLAY, AUDIO_CAPTURE]);
    await until(() => satellite.connected);
    link.send(message("intent.text", { text: "Bonjour." }, "t-1"));
    await link.nextOfType("ack");
    expect(shown).toEqual(["Bonjour."]);
    expect(core.offers).toEqual([]);
  });
});

describe("aloud", () => {
  it("declares the audio its voice has", () => {
    const names = (voice: FakeVoice) =>
      new Satellite({ core: "http://c", manifest: Manifest.of(DEVICE), tokens: new MemoryTokenStore(), voice }).manifest
        .names;
    expect([...names(new FakeVoice())]).toEqual([AUDIO_CAPTURE, AUDIO_PLAYBACK, TOOLS, ACKNOWLEDGE]);
    expect([...names(new FakeVoice({ capture: false }))]).toEqual([AUDIO_PLAYBACK, TOOLS, ACKNOWLEDGE]);
    expect(
      () =>
        new Satellite({
          core: "http://c",
          manifest: Manifest.of(DEVICE, AUDIO_CAPTURE),
          tokens: new MemoryTokenStore(),
        }),
    ).toThrow(/audio.capture is declared: it needs a voice with a microphone/);
  });

  it("offers audio only once welcomed with audio allowed, and opens what the welcome allows", async () => {
    const { voice, core } = await voiced();
    const run = await start([], { voice }, core);
    const link = await core.links.next();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(core.offers).toEqual([]);
    expect(voice.opened).toEqual([]);
    link.welcome([AUDIO_PLAYBACK]);
    const session = await core.audio.next();
    expect(core.offers[0]?.at).toBeGreaterThanOrEqual(link.welcomedAt ?? Number.POSITIVE_INFINITY);
    expect(core.offers[0]?.authorization).toBe("Bearer nst1_token-1");
    expect(voice.opened).toEqual([{ capture: false, playback: true }]);
    await until(() => session.peer.accepted);
    expect(run.satellite.audioConnections).toBe(1);
  });

  it("forgets its token and pairs again when the audio offer's token is refused", async () => {
    const { voice, core } = await voiced();
    const { codes } = await start([], { voice }, core);
    const link = await core.links.next();
    core.revoke(DEVICE.id); // after the link's hello, before the audio offer
    link.welcome([AUDIO_PLAYBACK]);
    const second = await greet(core, []);
    expect(core.offers.map((offer) => offer.authorization)).toEqual(["Bearer nst1_token-1"]);
    expect(codes).toHaveLength(2);
    expect((second.hello.payload as { token: string }).token).toBe("nst1_token-2");
  });

  it("offers no audio, and never opens the microphone, when audio is not allowed", async () => {
    const { voice, core } = await voiced();
    const { satellite } = await start([], { voice }, core);
    await greet(core, [IDENTIFY]);
    await until(() => satellite.connected);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(core.offers).toEqual([]);
    expect(voice.opened).toEqual([]);
  });

  it("pairs and links while the microphone waits for a person, and hears it once it opens", async () => {
    const { voice, core } = await voiced();
    voice.listenFailures = 2;
    const warn = vi.fn();
    const { satellite } = await start([], { voice, logger: { ...silent, warn }, locale: "en" }, core);
    await greet(core, [AUDIO_CAPTURE, AUDIO_PLAYBACK]);
    await until(() => satellite.connected);
    await until(() => voice.gate !== null);
    expect(voice.listened).toBe(3);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("The microphone failed (NotAllowedError"));
  });

  it("offers audio again when it fails while the link is up, and hangs it up with the link", async () => {
    const { voice, core } = await voiced();
    core.audioFailures = 1;
    const { satellite } = await start([], { voice }, core);
    const link = await greet(core, [AUDIO_CAPTURE]);
    const first = await core.audio.next();
    expect(core.offers).toHaveLength(2);
    first.drop();
    const second = await core.audio.next();
    expect(first.peer.closed).toBe(true);
    link.close(1001);
    await until(() => second.peer.closed);
    expect(satellite.audioConnections).toBe(2);
    const closes = voice.closed;
    await greet(core, [AUDIO_CAPTURE]); // reconnected: audio again
    await core.audio.next();
    expect(voice.closed).toBe(closes);
  });

  it("counts audio from the core as a heartbeat", async () => {
    const heartbeat = vi.fn();
    const { voice, core } = await voiced();
    await start([], { voice, body: { heartbeat } }, core);
    await greet(core, [AUDIO_PLAYBACK]);
    const session = await core.audio.next();
    heartbeat.mockClear();
    session.audio();
    expect(heartbeat).toHaveBeenCalled();
  });

  it("forgets its token and pairs again when an audio offer refuses it", async () => {
    const { voice, core } = await voiced();
    const { codes } = await start([], { voice }, core);
    const first = await core.links.next();
    core.revoke(DEVICE.id);
    first.welcome([AUDIO_CAPTURE]);
    const second = await core.links.next();
    expect(core.offers.map((o) => o.authorization)).toEqual(["Bearer nst1_token-1"]);
    expect((second.hello.payload as { token: string }).token).toBe("nst1_token-2");
    expect(codes).toHaveLength(2);
    expect(first.closed).toBe(true);
  });
});

describe("pairing", () => {
  it("declares the pairing methods its driver provides, configuration always", () => {
    const methods = (pairing: SatelliteOptions["pairing"]) =>
      new Satellite({
        core: "http://c",
        manifest: Manifest.of(DEVICE),
        tokens: new MemoryTokenStore(),
        ...(pairing === undefined ? {} : { pairing }),
      }).manifest.pairingMethods;
    expect(methods(undefined)).toEqual(["enrollment.provisioning"]);
    const scanner: QrScanner = { scan: async () => {} };
    expect(methods({ speak: () => {}, accepts: ["enrollment.input"], scanner })).toEqual([
      "device_code.speech",
      "enrollment.input",
      "enrollment.provisioning",
      "enrollment.qr",
    ]);
  });

  it("declares enrollment.qr only with a scanner, never from accepts alone", () => {
    const accepts = ["enrollment.qr"] as unknown as "enrollment.input"[];
    expect(() => pairingMethods({ accepts })).toThrow(/pairing.scanner/);
    expect(pairingMethods({ accepts: ["enrollment.input"] })).not.toContain("enrollment.qr");
  });

  it("pairs with an enrollment code read from a QR code while it waits, then closes the camera", async () => {
    const core = await FakeCore.start<AudioSession>({
      codes: { K7QF2M9X: "valid" },
      pendingPolls: Number.POSITIVE_INFINITY,
    });
    let closed = false;
    const seen: string[] = [];
    const scanner: QrScanner = {
      scan: (found, signal) =>
        new Promise((resolve) => {
          const frames = ["https://example.com/menu", `nestor+${core.url}/?code=K7QF2M9X`];
          const timer = setInterval(() => {
            const text = frames.shift() ?? `nestor+${core.url}/?code=K7QF2M9X`; // seen in every frame
            seen.push(text);
            found(text);
          }, 5);
          signal.addEventListener("abort", () => {
            clearInterval(timer);
            closed = true;
            resolve();
          });
        }),
    };
    const { satellite } = await start([], { pairing: { scanner, pollMs: 5 } }, core);
    expect(satellite.manifest.pairingMethods).toContain("enrollment.qr");
    await greet(core, []);
    expect(core.enrollments).toEqual([{ enrollment_code: "K7QF2M9X", method: "enrollment.qr" }]);
    expect(closed).toBe(true);
    const scanned = seen.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen).toHaveLength(scanned);
  });

  it("still pairs with its device code when the camera does not open, and says why", async () => {
    const warn = vi.fn();
    const core = await FakeCore.start<AudioSession>();
    const scanner: QrScanner = { scan: () => Promise.reject(new Error("NotAllowedError")) };
    await start([], { pairing: { scanner, pollMs: 5 }, logger: { ...silent, warn }, locale: "en" }, core);
    await greet(core, []);
    expect(warn).toHaveBeenCalledWith(
      "The camera did not open, so this device cannot scan a QR code (NotAllowedError).",
    );
  });

  it("never sends an enrollment code refused before it restarted, even once its token is refused", async () => {
    const tokens = new MemoryTokenStore();
    const core = await FakeCore.start<AudioSession>({ codes: { K7QF2M9X: "used" } });
    const pairing = { enrollment: `nestor+${core.url}/?code=K7QF2M9X`, pollMs: 5 };
    const options = { core: core.url, manifest: Manifest.of(DEVICE), tokens, pairing, logger: silent };
    const stopping = new AbortController();
    const first = new Satellite(options).run(stopping.signal);
    await greet(core, []);
    stopping.abort();
    await first;
    core.revoke(DEVICE.id); // at the next start, the token is refused and forgotten
    await start([], { ...options, backoffMs: [5, 20] }, core);
    const link = await greet(core, []);
    expect(core.pairRequests.map((r) => r.enrollment_code)).toEqual(["K7QF2M9X", undefined, undefined]);
    expect(core.refusedLinks).toEqual([4401]);
    expect((link.hello.payload as { token: string }).token).toBe("nst1_token-2");
  });

  it("pairs with the enrollment code it was configured with, presenting no device code", async () => {
    const core = await FakeCore.start<AudioSession>({ codes: { K7QF2M9X: "valid" } });
    const enrollment = `nestor+${core.url}/?code=K7QF-2M9X`;
    const { codes } = await start([], { pairing: { enrollment, pollMs: 5 } }, core);
    await greet(core, []);
    expect(core.pairRequests).toMatchObject([{ enrollment_code: "K7QF2M9X", method: "enrollment.provisioning" }]);
    expect(codes).toEqual([]);
  });

  it("without a screen or a voice, still pairs, its device code in the log", async () => {
    const warn = vi.fn();
    const core = await FakeCore.start<AudioSession>();
    await start([], { pairing: { pollMs: 5 }, logger: { ...silent, warn } }, core);
    await greet(core, []);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("042137"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("NESTOR_PAIRING_URI"));
  });

  it("takes an enrollment code typed while it waits", async () => {
    const core = await FakeCore.start<AudioSession>({
      codes: { K7QF2M9X: "valid" },
      pendingPolls: Number.POSITIVE_INFINITY,
    });
    const { satellite } = await start([], { pairing: { accepts: ["enrollment.input"], pollMs: 5 } }, core);
    await until(() => satellite.pending);
    await expect(satellite.enroll("k7qf-2m9x")).resolves.toEqual({ status: "approved" });
    await greet(core, []);
    expect(core.enrollments).toEqual([{ enrollment_code: "K7QF2M9X", method: "enrollment.input" }]);
    await expect(satellite.enroll("K7QF2M9X")).resolves.toEqual({ status: "not_pending" });
  });

  it("refuses an enrollment code through a method it does not declare", () => {
    const satellite = new Satellite({
      core: "http://c",
      manifest: Manifest.of(DEVICE),
      tokens: new MemoryTokenStore(),
    });
    expect(() => satellite.enroll("K7QF2M9X", "enrollment.qr")).toThrow(/enrollment.qr/);
  });

  it("stops with a clear error when the core speaks another protocol version", async () => {
    const { voice, core } = await voiced();
    core.protocolUnsupported = true;
    const run = await start([], { voice, locale: "fr" }, core);
    await expect(run.done).rejects.toBeInstanceOf(PairingError);
    await expect(run.done).rejects.toThrow(/autre version du protocole/);
    expect(voice.opened).toEqual([]);
  });
});

describe("identify", () => {
  it("is declared only with a body that can carry it out", () => {
    const options = { core: "http://c", tokens: new MemoryTokenStore() };
    expect(() => new Satellite({ ...options, manifest: Manifest.of(DEVICE, IDENTIFY) })).toThrow(ProtocolError);
    expect(
      () => new Satellite({ ...options, manifest: Manifest.of(DEVICE, IDENTIFY), body: { identify: () => {} } }),
    ).not.toThrow();
  });

  it("makes the device noticed while it waits to be paired, and once paired, acknowledged", async () => {
    const identify = vi.fn();
    const core = await FakeCore.start<AudioSession>({ pendingPolls: Number.POSITIVE_INFINITY });
    const { satellite } = await start([IDENTIFY], { body: { identify } }, core);
    await until(() => satellite.pending);
    core.identify();
    await until(() => identify.mock.calls.length === 1);
    core.approve();
    const link = await greet(core, [IDENTIFY]);
    link.send(message("intent.identify", {}, "i-1"));
    expect(await link.nextOfType("ack")).toMatchObject({ payload: { of: "i-1" } });
    expect(identify).toHaveBeenCalledTimes(2);
  });
});

/** A device's own software source: what it finds, what it installed, whether it started again. */
class FakeUpdater implements Updater {
  installed: string[] = [];
  restarts = 0;
  kept = 0;
  constructor(
    public found: string | null = "0.6.0",
    public rolledBack: string | null = null,
    public broken = false,
  ) {}
  newer = async () => {
    if (this.broken) throw new Error("registry unreachable");
    return this.found;
  };
  install = async (version: string) => {
    if (version === "9.9.9") throw new Error("disk full");
    this.installed.push(version);
  };
  restart = () => {
    this.restarts += 1;
  };
  welcomed = async () => {
    this.kept += 1;
  };
  failed = async () => {
    const version = this.rolledBack;
    this.rolledBack = null;
    return version;
  };
}

/** The update.status messages received, until one matches. */
async function statusUntil(link: CoreLink, state: string): Promise<{ state: string; version?: string }> {
  for (;;) {
    const payload = (await link.nextOfType("update.status")).payload as { state: string; version?: string };
    if (payload.state === state) return payload;
  }
}

describe("updates", () => {
  it("are declared by an updater, and refused when declared without one", () => {
    const options = { core: "http://c", tokens: new MemoryTokenStore() };
    expect(() => new Satellite({ ...options, manifest: Manifest.of(DEVICE, UPDATE) })).toThrow(/an updater/);
    const satellite = new Satellite({ ...options, manifest: Manifest.of(DEVICE), updater: new FakeUpdater() });
    expect(satellite.manifest.has(UPDATE)).toBe(true);
  });

  it("say where the software stands once welcomed: the newer version found, or nothing newer", async () => {
    const updater = new FakeUpdater();
    const { core } = await start([], { updater });
    const link = await greet(core, [UPDATE]);
    expect((await link.nextOfType("update.status")).payload).toEqual({ state: "available", version: "0.6.0" });
    expect(updater.kept).toBe(1);
    updater.found = null;
    link.close(1001);
    const again = await greet(core, [UPDATE]);
    // checked again at most once a day: the version found earlier is said again
    expect((await again.nextOfType("update.status")).payload).toEqual({ state: "available", version: "0.6.0" });
  });

  it("install the version found once asked, after the ack, then start again on it", async () => {
    const updater = new FakeUpdater();
    const { core } = await start([], { updater });
    const link = await greet(core, [UPDATE]);
    await statusUntil(link, "available");
    link.send(message("intent.update", { version: "0.6.0" }, "u-1"));
    const next = [await link.received.next(), await link.received.next()];
    expect(next.map((m) => m.type)).toEqual(["ack", "update.status"]);
    expect(next[1]?.payload).toEqual({ state: "installing", version: "0.6.0" });
    await until(() => updater.restarts === 1);
    expect(updater.installed).toEqual(["0.6.0"]);
  });

  it("never install a version the device did not find, older or not", async () => {
    const updater = new FakeUpdater();
    const { core } = await start([], { updater });
    const link = await greet(core, [UPDATE]);
    await statusUntil(link, "available");
    link.send(message("intent.update", { version: "0.0.0" }, "u-1"));
    expect(await link.nextOfType("ack")).toMatchObject({ payload: { of: "u-1" } });
    expect((await link.nextOfType("update.status")).payload).toEqual({ state: "available", version: "0.6.0" });
    expect(updater.installed).toEqual([]);
    expect(updater.restarts).toBe(0);
  });

  it("report a version that did not install, and keep running the current one", async () => {
    const updater = new FakeUpdater("9.9.9");
    const { core } = await start([], { updater });
    const link = await greet(core, [UPDATE]);
    await statusUntil(link, "available");
    link.send(message("intent.update", { version: "9.9.9" }, "u-1"));
    expect(await statusUntil(link, "failed")).toEqual({ state: "failed", version: "9.9.9" });
    expect(updater.restarts).toBe(0);
  });

  it("report once a version that did not start and was rolled back", async () => {
    const updater = new FakeUpdater("0.6.0", "0.6.0");
    const { core } = await start([], { updater });
    const link = await greet(core, [UPDATE]);
    expect((await link.nextOfType("update.status")).payload).toEqual({ state: "failed", version: "0.6.0" });
    link.close(1001);
    const again = await greet(core, [UPDATE]);
    expect((await again.nextOfType("update.status")).payload).toEqual({ state: "available", version: "0.6.0" });
  });

  it("say nothing when the source cannot be read", async () => {
    const updater = new FakeUpdater("0.6.0", null, true);
    const { core, satellite } = await start([], { updater });
    const link = await greet(core, [UPDATE]);
    link.send(message("intent.update", { version: "0.6.0" }, "u-1"));
    expect(await link.nextOfType("ack")).toMatchObject({ payload: { of: "u-1" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(link.received.pending.some((m) => m.type === "update.status")).toBe(false);
    expect(updater.installed).toEqual([]);
    expect(satellite.connected).toBe(true);
  });

  it("are neither checked nor installed when the household did not allow them", async () => {
    const updater = new FakeUpdater();
    const newer = vi.spyOn(updater, "newer");
    const { core } = await start([], { updater });
    const link = await greet(core, []);
    link.send(message("intent.update", { version: "0.6.0" }, "u-1"));
    expect(await link.nextOfType("ack")).toMatchObject({ payload: { of: "u-1" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(newer).not.toHaveBeenCalled();
    expect(updater.installed).toEqual([]);
  });
});

describe("observations", () => {
  it("are sent once welcomed, and follow what the household allowed", async () => {
    const { core, satellite } = await start([PERSON_DETECTION]);
    const link = await greet(core, [PERSON_DETECTION]);
    await until(() => satellite.connected);
    expect(satellite.personDetected(2, 0.9)).toBe(true);
    expect(await link.nextOfType("observation.person.detected")).toMatchObject({
      payload: { count: 2, confidence: 0.9 },
    });
    link.welcome([]);
    await until(() => satellite.welcome?.capabilities.size === 0);
    expect(() => satellite.personDetected(2, 0.9)).toThrow(CapabilityNotAllowed);
  });

  it("need their capability declared, and are not queued while disconnected", () => {
    const blind = new Satellite({
      core: "http://127.0.0.1:9",
      manifest: Manifest.of(DEVICE),
      tokens: new MemoryTokenStore(),
    });
    expect(() => blind.personDetected(1, 0.9)).toThrow(CapabilityNotAllowed);
    const satellite = new Satellite({
      core: "http://127.0.0.1:9",
      manifest: Manifest.of(DEVICE, PERSON_DETECTION),
      tokens: new MemoryTokenStore(),
    });
    expect(satellite.personDetected(1, 0.9)).toBe(false);
    expect(() => satellite.personDetected(-1, 0.9)).toThrow();
  });

  it("from a device without optional capabilities: none can be sent, and the link still works", async () => {
    const { core, satellite } = await start([]);
    const link = await greet(core, []);
    link.send(message("intent.beat", {}, "i-1"));
    expect(await link.nextOfType("ack")).toMatchObject({ payload: { of: "i-1" } });
    expect(() => satellite.personDetected(1, 1)).toThrow(CapabilityNotAllowed);
  });
});

describe("the device code said aloud", () => {
  const satellite = (options: Partial<SatelliteOptions> = {}) =>
    new Satellite({ core: "http://c", manifest: Manifest.of(DEVICE), tokens: new MemoryTokenStore(), ...options });

  it("is declared for a voice with a speaker and no screen, and said with the bundled voice", async () => {
    const speaker = new RecordingSpeaker();
    const voice = new FakeVoice({ speaker });
    const core = await FakeCore.start<AudioSession>({ voice, pendingPolls: Number.POSITIVE_INFINITY });
    const { satellite: s } = await start([], { voice, pairing: { pollMs: 5 } }, core);
    expect(s.manifest.pairingMethods).toEqual(["device_code.speech", "enrollment.provisioning"]);
    await until(() => speaker.samples > 0);
    expect(voice.opened).toEqual([]); // the speaker says the code; no audio connection before the link
    core.approve();
    await greet(core, []);
    const said = speaker.samples;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(speaker.samples).toBe(said);
  });

  it("is not declared without a speaker, nor for a voice without playback", () => {
    expect(satellite({ voice: new FakeVoice() }).manifest.pairingMethods).toEqual(["enrollment.provisioning"]);
    const speaker = new RecordingSpeaker();
    expect(satellite({ voice: new FakeVoice({ speaker, playback: false }) }).manifest.pairingMethods).toEqual([
      "enrollment.provisioning",
    ]);
    expect(() => satellite({ pairing: { voice: true } })).toThrow(/a voice with a speaker/);
  });

  it("is left to the screen when there is one, unless asked for", () => {
    const display = () => {};
    const voice = new FakeVoice({ speaker: new RecordingSpeaker() });
    expect(satellite({ voice, pairing: { display } }).manifest.pairingMethods).toEqual([
      "device_code.display",
      "enrollment.provisioning",
    ]);
    expect(satellite({ voice, pairing: { display, voice: true } }).manifest.pairingMethods).toEqual([
      "device_code.display",
      "device_code.speech",
      "enrollment.provisioning",
    ]);
  });

  it("goes through the driver's own voice when it has one", async () => {
    const speaker = new RecordingSpeaker();
    const said: string[] = [];
    const voice = new FakeVoice({ speaker });
    const core = await FakeCore.start<AudioSession>({ voice });
    await start([], { voice, pairing: { speak: (text) => said.push(text), pollMs: 5 } }, core);
    await greet(core, []);
    expect(said).toEqual(["Pairing code: 0, 4, 2, 1, 3, 7. I repeat: 0, 4, 2, 1, 3, 7."]);
    expect(speaker.samples).toBe(0);
  });
});

describe("waking", () => {
  /** A frame of the microphone at 16 kHz, 20 ms, every sample `value`. */
  const frame = (value: number) => new Int16Array(320).fill(value);
  const first = (pcm: Int16Array | null | undefined) => pcm?.[0];
  /** Until the intent `id` is acknowledged: carried out. */
  async function acked(link: CoreLink, id: string): Promise<void> {
    while (((await link.nextOfType("ack")).payload as { of?: string }).of !== id) {}
  }

  /** Linked with its microphone allowed, the audio connected, the microphone heard once. */
  async function linked(options: Partial<SatelliteOptions> = {}, allowed = [AUDIO_CAPTURE, AUDIO_PLAYBACK]) {
    if (options.wakeWord !== undefined) options = { vad: SPEAKING, ...options };
    const voice = (options.voice as FakeVoice | undefined) ?? new FakeVoice();
    const core = await FakeCore.start<AudioSession>({ voice });
    const shown: string[] = [];
    const warnings: string[] = [];
    const run = await start(
      [],
      {
        voice,
        locale: "en",
        logger: { ...silent, warn: (line) => warnings.push(line) },
        body: { engaged: (uses) => shown.push([...uses].join("+") || "rest") },
        ...options,
      },
      core,
    );
    const link = await greet(core, allowed);
    const session =
      allowed.includes(AUDIO_CAPTURE) || allowed.includes(AUDIO_PLAYBACK) ? await core.audio.next() : null;
    await until(() => run.satellite.audioConnections === (session === null ? 0 : 1) && voice.gate !== null);
    voice.hear(frame(0));
    return { ...run, voice, link, session, shown, warnings };
  }

  it("is asleep once welcomed: only silence goes out, nothing woke it (W1)", async () => {
    const { voice, link, satellite, shown } = await linked();
    expect(satellite.engaged.has("voice")).toBe(false);
    expect([...(voice.hear(frame(9000)) ?? [])].every((sample) => sample === 0)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(link.received.pending.some((m) => m.type === "observation.wake")).toBe(false);
    expect(shown).toEqual([]);
  });

  it("wakes on a person's action: says so, shows it, and sends its microphone at once (W2, W3)", async () => {
    const { voice, link, satellite, shown } = await linked();
    expect(satellite.wake()).toBe(true);
    expect(first(voice.hear(frame(1200)))).toBe(1200);
    expect(await link.nextOfType("observation.wake")).toMatchObject({ payload: { by: "manual" } });
    expect(satellite.engaged.has("voice")).toBe(true);
    expect(shown).toEqual(["voice"]);
    expect(satellite.wake()).toBe(true); // awake already: nothing more said
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(link.received.pending.some((m) => m.type === "observation.wake")).toBe(false);
  });

  it("wakes on its word, sending the word whole first (W2, W3)", async () => {
    let heard = 0;
    const word = {
      spanMs: 0,
      async listen(request: WakeWordRequest) {
        this.spanMs = request.word === "Hey Jarvis" ? 80 : 20; // as long as the word it listens for now
        return "keywords" as const;
      },
      hear: (pcm: Int16Array) => {
        heard += 1;
        return pcm[0] === 5 ? { word: "Hey Jarvis", score: 0.93 } : null;
      },
    };
    const { voice, link } = await linked({ wakeWord: word, listenFor: { word: "Hi" } });
    await until(() => word.spanMs === 20);
    voice.hear(frame(0));
    const household = { word: "Hey Jarvis", variants: [], sensitivity: 0.5 };
    link.send(message("intent.wake_word", household, "w-1"));
    await until(() => word.spanMs === 80); // four frames
    for (const value of [1, 2, 3, 4]) expect(first(voice.hear(frame(value)))).toBe(0); // the word: frames 2 to 4
    expect(first(voice.hear(frame(5)))).toBe(0); // detected after it ends: heard on the device only
    expect(await link.nextOfType("observation.wake")).toMatchObject({
      payload: { by: "word", word: "Hey Jarvis", score: 0.93 },
    });
    const sent = [6, 7, 8, 9, 10].map((value) => first(voice.hear(frame(value))));
    expect(sent).toEqual([2, 3, 4, 5, 6]); // the word whole, then the room as it comes: nothing lost
    const before = heard;
    voice.hear(frame(5));
    expect(heard).toBe(before); // awake, the word is not listened for: said again, it changes nothing (W4)
  });

  it("catches up over the silence it kept, with a voice activity, never over speech (W3)", async () => {
    const word = {
      spanMs: 300,
      listen: async () => "keywords" as const,
      hear: (pcm: Int16Array) => (pcm[0] === 20 ? { word: "Nestor", score: 1 } : null),
    };
    const vad = { speech: (pcm: Int16Array) => (pcm[0] ?? 0) >= 1000 };
    const { voice } = await linked({ wakeWord: word, vad });
    for (let value = 1; value <= 20; value++) voice.hear(frame(value)); // frames 6 to 20 are kept: 300 ms
    // Speech starts: the voice activity tells it 100 ms late, so the 5 frames before it are kept.
    expect(first(voice.hear(frame(1000)))).toBe(16);
    expect(first(voice.hear(frame(1001)))).toBe(17);
  });

  it("goes back to sleep on intent.sleep, whatever its reason, acknowledged (W4)", async () => {
    const { voice, link, satellite, shown } = await linked();
    for (const payload of [{ reason: "ended" }, { reason: "a reason of a newer core" }]) {
      satellite.wake();
      link.send(message("intent.sleep", payload, `s-${payload.reason}`));
      await acked(link, `s-${payload.reason}`);
      expect(satellite.engaged.has("voice")).toBe(false);
      expect(first(voice.hear(frame(1200)))).toBe(0);
    }
    expect(shown).toEqual(["voice", "rest", "voice", "rest"]);
  });

  it("holds the conversation the core asks for while awake, once, until it sleeps with the voice", async () => {
    const { link, satellite, shown } = await linked();
    satellite.wake();
    for (const id of ["t-1", "t-2"]) {
      link.send(message("intent.attention", {}, id));
      await acked(link, id); // the second changes nothing
    }
    link.send(message("intent.sleep", { reason: "ended" }, "s-1"));
    await acked(link, "s-1");
    link.send(message("intent.attention", {}, "t-3"));
    await acked(link, "t-3"); // asleep: nothing changes
    satellite.wake();
    expect(shown).toEqual(["voice", "voice+conversation", "rest", "voice"]);
  });

  it("is cut off by a person: back to sleep, the core told (W4)", async () => {
    const { voice, link, satellite } = await linked();
    expect(satellite.cancel()).toBe(false); // asleep: nothing to cut off
    satellite.wake();
    expect(satellite.cancel()).toBe(true);
    expect(await link.nextOfType("observation.wake.cancelled")).toMatchObject({ payload: {} });
    expect(first(voice.hear(frame(1200)))).toBe(0);
  });

  it("goes back to sleep when its audio or its link is lost (W4)", async () => {
    const { core, link, session, satellite } = await linked();
    satellite.wake();
    session?.drop();
    await until(() => !satellite.engaged.has("voice"));
    await core.audio.next();
    await until(() => satellite.audioConnections === 2);
    satellite.wake();
    link.drop();
    await until(() => !satellite.engaged.has("voice"));
  });

  it("listens when the core asks right after its voice played, and confirms it; never before (W5)", async () => {
    const { voice, link, session, satellite } = await linked();
    link.send(message("intent.listen", {}, "l-1"));
    await acked(link, "l-1");
    expect(satellite.engaged.has("voice")).toBe(false); // it played nothing: the core cannot open its microphone
    session?.speak();
    link.send(message("intent.listen", {}, "l-2"));
    expect(await link.nextOfType("observation.wake")).toMatchObject({ payload: { by: "listen" } });
    expect(satellite.engaged.has("voice")).toBe(true);
    expect(first(voice.hear(frame(1200)))).toBe(1200);
    satellite.cancel(); // cut off: what the core said last no longer opens it
    link.send(message("intent.listen", {}, "l-3"));
    await acked(link, "l-3");
    expect(satellite.engaged.has("voice")).toBe(false);
  });

  it("reports when people speak while it sleeps, with a voice activity, sending no sound (W6)", async () => {
    const vad = { speech: (pcm: Int16Array) => (pcm[0] ?? 0) >= 1000 };
    const { voice, link, satellite } = await linked({ vad }, [AUDIO_CAPTURE, AUDIO_PLAYBACK, SPEECH_ACTIVITY]);
    expect(satellite.manifest.has(SPEECH_ACTIVITY)).toBe(true);
    for (let i = 0; i < 9; i++) voice.hear(frame(1000)); // 180 ms: not yet
    voice.hear(frame(1000));
    expect(await link.nextOfType("observation.speech.activity")).toMatchObject({ payload: { active: true } });
    for (let i = 0; i < 50; i++) expect(first(voice.hear(frame(0)))).toBe(0); // a second of silence
    expect(await link.nextOfType("observation.speech.activity")).toMatchObject({ payload: { active: false } });
  });

  it("woken while Nestor cannot be reached, says so aloud and sleeps on", async () => {
    const speaker = new RecordingSpeaker();
    const voice = new FakeVoice({ speaker });
    const warnings: string[] = [];
    const core = await FakeCore.start<AudioSession>({ voice });
    const { satellite } = await start(
      [],
      { voice, locale: "en", logger: { ...silent, warn: (l) => warnings.push(l) } },
      core,
    );
    await until(() => voice.gate !== null);
    voice.hear(frame(0)); // its microphone is heard before any link
    expect(satellite.wake()).toBe(false);
    expect(satellite.engaged.has("voice")).toBe(false);
    expect(warnings).toContain("Woken, but Nestor cannot be reached: back to sleep.");
    await until(() => speaker.samples > 16_000); // "I can't reach Nestor right now.", over a second
  });

  it("woken on a core that does not take its microphone, only says so in its log", async () => {
    const speaker = new RecordingSpeaker();
    const { satellite, warnings } = await linked({ voice: new FakeVoice({ speaker }) }, [AUDIO_PLAYBACK]);
    expect(satellite.wake()).toBe(false);
    expect(warnings).toContain("Woken, but Nestor does not take this device's microphone: back to sleep.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(speaker.samples).toBe(0);
  });

  it("needs a microphone to wake, and to listen for a word or for speech; a word needs a vad", () => {
    const make = (options: Partial<SatelliteOptions>) =>
      new Satellite({ core: "http://c", manifest: Manifest.of(DEVICE), tokens: new MemoryTokenStore(), ...options });
    expect(() => make({}).wake()).toThrow(CapabilityNotAllowed);
    const vad = { speech: () => false };
    const wakeWord = { listen: async () => "keywords" as const, hear: () => null };
    expect(() => make({ voice: new FakeVoice({ capture: false }), vad })).toThrow(/a vad listens to the microphone/);
    expect(() => make({ wakeWord })).toThrow(/a wake word listens to the microphone/);
    expect(() => make({ voice: new FakeVoice(), wakeWord })).toThrow(/a wake word needs a vad/); // to catch up after it
    expect(make({ voice: new FakeVoice(), vad }).manifest.has(SPEECH_ACTIVITY)).toBe(true);
    expect(() => make({ voice: new FakeVoice(), manifest: Manifest.of(DEVICE, SPEECH_ACTIVITY) })).toThrow(
      /audio.speech_activity is declared: it needs a vad/,
    );
  });
});

describe("the household's wake word (W7)", () => {
  const MODEL_BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  /** `MODEL_BYTES`' SHA-256. */
  const DIGEST = createHash("sha256").update(MODEL_BYTES).digest("hex");
  const described = (sha256 = DIGEST, size = MODEL_BYTES.length, format = "livekit-v2") => ({ sha256, size, format });
  /** The household's setting, with `changed` instead. */
  const setting = (changed: Record<string, unknown> = {}) => ({
    word: "Nestor",
    variants: [],
    sensitivity: 0.5,
    ...changed,
  });

  /** An engine that records what it was asked to listen for and the frames it heard; it may fail. */
  class RecordingEngine implements WakeWord {
    readonly asked: WakeWordRequest[] = [];
    heard = 0;
    constructor(private readonly fails: (request: WakeWordRequest) => boolean = () => false) {}
    async listen(request: WakeWordRequest): Promise<"keywords" | "model"> {
      this.asked.push(request);
      if (this.fails(request)) throw new Error("the engine broke");
      return request.model === undefined ? "keywords" : "model";
    }
    hear(): null {
      this.heard += 1;
      return null;
    }
  }

  /** Linked with the microphone allowed and the household's `wake` in the welcome. */
  async function welcomed(
    options: Partial<SatelliteOptions>,
    wake: Record<string, unknown>,
    served: [string, Uint8Array] = [DIGEST, MODEL_BYTES],
  ) {
    if (options.wakeWord !== undefined) options = { vad: SPEAKING, ...options };
    const voice = new FakeVoice();
    const core = await FakeCore.start<AudioSession>({ voice });
    core.wakeModels.set(...served);
    const warnings: string[] = [];
    const run = await start(
      [],
      { voice, locale: "en", logger: { ...silent, warn: (line) => warnings.push(line) }, ...options },
      core,
    );
    const link = await core.links.next();
    link.welcome([AUDIO_CAPTURE, AUDIO_PLAYBACK], "salon", true, { wake });
    return { ...run, voice, link, warnings };
  }

  const said = async (link: CoreLink) => (await link.nextOfType("observation.wake_word")).payload;

  it("listens for the word, variants and sensitivity of the welcome, then of each intent.wake_word, and says how", async () => {
    const engine = new RecordingEngine();
    const { link } = await welcomed({ wakeWord: engine }, setting());
    expect(await said(link)).toEqual({ word: "Nestor", engine: "keywords" });
    link.send(message("intent.wake_word", setting({ word: "Richie", variants: ["Ritchie", "Richi"] }), "w-1"));
    expect((await link.nextOfType("ack")).payload).toEqual({ of: "w-1" });
    expect(await said(link)).toEqual({ word: "Richie", engine: "keywords" });
    link.send(
      message("intent.wake_word", setting({ word: "Richie", variants: ["Ritchie", "Richi"], sensitivity: 0.8 })),
    );
    expect(await said(link)).toEqual({ word: "Richie", engine: "keywords" });
    expect(engine.asked).toEqual([
      { word: "Nestor", variants: [], sensitivity: 0.5 },
      { word: "Richie", variants: ["Ritchie", "Richi"], sensitivity: 0.5 },
      { word: "Richie", variants: ["Ritchie", "Richi"], sensitivity: 0.8 },
    ]);
  });

  it("listens for its own word until the core gives the household's, then keeps that one across links", async () => {
    const engine = new RecordingEngine();
    const own = { word: "Jarvis", variants: ["Djarvis"], sensitivity: 0.3 };
    const { core, link } = await welcomed({ wakeWord: engine, listenFor: own }, setting());
    expect(await said(link)).toEqual({ word: "Nestor", engine: "keywords" });
    link.close(1001);
    const again = await core.links.next();
    again.welcome([AUDIO_CAPTURE, AUDIO_PLAYBACK], "salon", true, { wake: setting() });
    expect(await said(again)).toEqual({ word: "Nestor", engine: "keywords" });
    // The same setting is not loaded again.
    expect(engine.asked).toEqual([own, { word: "Nestor", variants: [], sensitivity: 0.5 }]);
  });

  it("hands the household's model, fetched as the paired device and checked, to the engine of its format", async () => {
    const keywords = new RecordingEngine();
    const livekit = new RecordingEngine();
    const wakeWord = wakeWords({ keywords, models: { "livekit-v2": livekit } });
    const { core, link, tokens, voice } = await welcomed({ wakeWord }, setting({ model: described() }));
    expect(await said(link)).toEqual({ word: "Nestor", engine: "model" });
    expect(livekit.asked).toEqual([
      {
        word: "Nestor",
        variants: [],
        sensitivity: 0.5,
        model: { format: "livekit-v2", sha256: DIGEST, bytes: MODEL_BYTES },
      },
    ]);
    const token = await tokens.load(core.url, DEVICE.id);
    expect(core.modelFetches).toEqual([{ sha256: DIGEST, authorization: `Bearer ${token}` }]);
    voice.hear(new Int16Array(320));
    expect([keywords.heard, livekit.heard]).toEqual([0, 1]); // the model's engine hears the room
    link.send(message("intent.wake_word", setting()));
    expect(await said(link)).toEqual({ word: "Nestor", engine: "keywords" });
    voice.hear(new Int16Array(320));
    expect([keywords.heard, livekit.heard]).toEqual([1, 1]); // the model removed, keywords hear it
  });

  const other = "f".repeat(64);
  it.each([
    // the core serves other bytes under the digest it described
    ["whose bytes are not the ones described", described(other), [other, MODEL_BYTES], /not the one described/],
    ["of another size", described(DIGEST, 9), [DIGEST, MODEL_BYTES], /not the one described/],
    ["that the core does not serve", described(other), [DIGEST, MODEL_BYTES], /HTTP 404/],
  ] as const)("never uses a model %s: it says why and listens by keywords", async (_case, model, served, why) => {
    const keywords = new RecordingEngine();
    const livekit = new RecordingEngine();
    const wakeWord = wakeWords({ keywords, models: { "livekit-v2": livekit } });
    const { link, warnings } = await welcomed({ wakeWord }, setting({ model }), [...served]);
    expect(await said(link)).toMatchObject({ word: "Nestor", engine: "keywords", error: expect.stringMatching(why) });
    expect([keywords.asked, livekit.asked]).toEqual([[{ word: "Nestor", variants: [], sensitivity: 0.5 }], []]);
    expect(warnings.some((line) => line.startsWith('Listening for "Nestor" by keywords'))).toBe(true);
  });

  it("does not fetch a model of a format it has no engine for: it says so and listens by keywords", async () => {
    const wakeWord = wakeWords({ keywords: new RecordingEngine(), models: { "livekit-v2": new RecordingEngine() } });
    const model = described(DIGEST, MODEL_BYTES.length, "my-own.v1");
    const { core, link } = await welcomed({ wakeWord }, setting({ model }));
    expect(await said(link)).toEqual({
      word: "Nestor",
      engine: "keywords",
      error: "this device cannot load my-own.v1 models",
    });
    expect(core.modelFetches).toEqual([]);
  });

  it("tries the model again on the next link when it could not be fetched, never one it has no engine for", async () => {
    const relink = async (core: FakeCore<AudioSession>, link: CoreLink, wake: Record<string, unknown>) => {
      link.close(1001);
      const again = await core.links.next();
      again.welcome([AUDIO_CAPTURE, AUDIO_PLAYBACK], "salon", true, { wake });
      return said(again);
    };
    const missing = setting({ model: described("0".repeat(64)) });
    const loading = wakeWords({ keywords: new RecordingEngine(), models: { "livekit-v2": new RecordingEngine() } });
    const first = await welcomed({ wakeWord: loading }, missing);
    await said(first.link);
    expect(await relink(first.core, first.link, missing)).toMatchObject({ engine: "keywords" });
    expect(first.core.modelFetches).toHaveLength(2);
    await first.stop();
    const keywords = new RecordingEngine();
    const second = await welcomed({ wakeWord: keywords }, setting({ model: described() }));
    await said(second.link);
    expect(await relink(second.core, second.link, setting({ model: described() }))).toMatchObject({
      engine: "keywords",
      error: "this device cannot load livekit-v2 models",
    });
    expect(keywords.asked).toHaveLength(1);
  });

  it("listens by keywords when the engine of the model's format fails to load it", async () => {
    const broken = new RecordingEngine(() => true);
    const wakeWord = wakeWords({ keywords: new RecordingEngine(), models: { "livekit-v2": broken } });
    const { link } = await welcomed({ wakeWord }, setting({ model: described() }));
    expect(await said(link)).toEqual({ word: "Nestor", engine: "keywords", error: "the engine broke" });
  });

  it("says it listens for nothing when its engine fails, and when it has none", async () => {
    const broken = new RecordingEngine(() => true);
    const first = await welcomed({ wakeWord: broken }, setting());
    expect(await said(first.link)).toEqual({
      word: "Nestor",
      engine: "none",
      error: "the wake word engine failed: the engine broke",
    });
    await first.stop();
    const { link } = await welcomed({}, setting());
    expect(await said(link)).toEqual({ word: "Nestor", engine: "none" });
  });

  it("says which model it cannot load even with no engine at all", async () => {
    const { link } = await welcomed({}, setting({ model: described() }));
    expect(await said(link)).toEqual({
      word: "Nestor",
      engine: "none",
      error: "this device cannot load livekit-v2 models",
    });
  });

  it("is never given to a device without a microphone", async () => {
    const core = await FakeCore.start<AudioSession>();
    await start([], { voice: new FakeVoice({ capture: false }) }, core);
    const link = await core.links.next();
    link.welcome([AUDIO_PLAYBACK], "salon", true, { wake: setting() });
    link.send(message("intent.wake_word", setting(), "w-1"));
    expect((await link.nextOfType("ack")).payload).toEqual({ of: "w-1" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(link.received.pending.some((m) => m.type === "observation.wake_word")).toBe(false);
  });
});

describe("its tools", () => {
  const nod = (run: Tool["run"]): Tool => ({
    name: "nod",
    description: "Nod the robot's head once, as a yes.",
    parameters: { type: "object", properties: { times: { type: "integer" } } },
    risk: "write",
    run,
  });

  it("are declared, run when the core calls one and answered, the device engaged meanwhile", async () => {
    const engaged: string[][] = [];
    let finish: (text: string) => void = () => {};
    const tool = nod(() => new Promise<string>((resolve) => (finish = resolve)));
    const { core } = await start([], { tools: [tool], body: { engaged: (uses) => engaged.push([...uses]) } });
    const link = await greet(core, [TOOLS]);
    const { manifest } = (link.hello as { payload: { manifest: { capabilities: unknown; tools: unknown } } }).payload;
    expect(manifest.capabilities).toEqual([{ name: TOOLS }]);
    expect(manifest.tools).toEqual([
      { name: "nod", description: tool.description, parameters: tool.parameters, risk: "write" },
    ]);
    link.send(message("intent.tool.call", { call_id: "c-1", name: "nod", arguments: { times: 2 } }, "t-1"));
    expect((await link.nextOfType("ack")).payload).toEqual({ of: "t-1" });
    await until(() => engaged.length === 1);
    finish("nodded twice");
    expect((await link.nextOfType("observation.tool.result")).payload).toEqual({
      call_id: "c-1",
      output: "nodded twice",
    });
    expect(engaged).toEqual([["tool"], []]);
  });

  it("are not run when the household did not allow them, the call answered all the same", async () => {
    const run = vi.fn(() => "nodded");
    const { core } = await start([], { tools: [nod(run)] });
    const link = await greet(core, []);
    link.send(message("intent.tool.call", { call_id: "c-1", name: "nod", arguments: {} }, "t-1"));
    expect((await link.nextOfType("ack")).payload).toEqual({ of: "t-1" });
    expect((await link.nextOfType("observation.tool.result")).payload).toEqual({
      call_id: "c-1",
      error: "this device's tools are not allowed",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("are taken from a manifest that already declares them, each declared one needing its handler", () => {
    const tool = nod(() => "nodded");
    const manifest = providedCapabilities(Manifest.of(DEVICE), { tools: [tool] });
    expect(providedCapabilities(manifest, { tools: [tool] }).toJSON()).toEqual(manifest.toJSON());
    expect(
      () => new Satellite({ core: "http://core", manifest, tokens: new MemoryTokenStore(), tools: [tool] }),
    ).not.toThrow();
    expect(() => providedCapabilities(manifest, {})).toThrow("the tool nod is declared: it needs a handler");
    expect(() => providedCapabilities(manifest, { tools: [{ ...tool, risk: "read" }] })).toThrow(
      "the tool nod is declared otherwise than the one given",
    );
  });

  it("are refused when declared without handlers", () => {
    expect(
      () =>
        new Satellite({ core: "http://core", manifest: Manifest.of(DEVICE, TOOLS), tokens: new MemoryTokenStore() }),
    ).toThrow(/tools/);
  });
});

describe("an acknowledgement", () => {
  it("is declared by a device that can show it: a speaker for its sounds, or a body that expresses", () => {
    const names = (manifest: Manifest, voice?: FakeVoice) =>
      new Satellite({ core: "http://c", manifest, tokens: new MemoryTokenStore(), ...(voice ? { voice } : {}) })
        .manifest.names;
    expect(names(Manifest.of(DEVICE), new FakeVoice({ playback: false })).has(ACKNOWLEDGE)).toBe(false);
    expect(names(Manifest.of(DEVICE)).has(ACKNOWLEDGE)).toBe(false); // in writing only: nothing to show it with
    expect([...names(Manifest.of(DEVICE, EXPRESSION))]).toEqual([EXPRESSION, ACKNOWLEDGE]);
    const declared = Manifest.of(DEVICE, ACKNOWLEDGE);
    expect(() => names(declared)).toThrow(/device.acknowledge is declared: it needs/);
    expect([...names(declared, new FakeVoice())]).toEqual([ACKNOWLEDGE, AUDIO_CAPTURE, AUDIO_PLAYBACK, TOOLS]);
  });

  it("goes to the body with its meaning, and plays that meaning's sound on a speaker the core may play on", async () => {
    const speaker = new RecordingSpeaker();
    const acknowledged = vi.fn();
    const { voice, core } = await voiced({ speaker });
    await start([], { voice, body: { acknowledge: acknowledged } }, core);
    const link = await greet(core, [AUDIO_PLAYBACK]);
    link.send(message("intent.acknowledge", { meaning: "failed" }, "a-1"));
    expect((await link.nextOfType("ack")).payload).toEqual({ of: "a-1" });
    expect(acknowledged).toHaveBeenCalledWith("failed");
    const failed = bundledSound("failed");
    await until(() => speaker.samples >= failed.length);
    expect(speaker.audio()).toEqual(failed);
  });

  it("plays no sound for a meaning left out of its cues, and the body hears it all the same", async () => {
    const speaker = new RecordingSpeaker();
    const acknowledged = vi.fn();
    const { voice, core } = await voiced({ speaker });
    await start([], { voice, cues: ["failed"], body: { acknowledge: acknowledged } }, core);
    const link = await greet(core, [AUDIO_PLAYBACK]);
    link.send(message("intent.acknowledge", { meaning: "done" }, "a-1"));
    await link.nextOfType("ack");
    expect(acknowledged).toHaveBeenCalledWith("done");
    await new Promise((resolve) => setTimeout(resolve, 300)); // longer than the chime would play
    expect(speaker.samples).toBe(0);
    link.send(message("intent.acknowledge", { meaning: "failed" }, "a-2"));
    const failed = bundledSound("failed");
    await until(() => speaker.samples >= failed.length);
    expect(speaker.audio()).toEqual(failed);
  });

  it("is silent where the core may not play", async () => {
    const speaker = new RecordingSpeaker();
    const { voice, core } = await voiced({ speaker });
    await start([], { voice, body: { acknowledge: () => {} } }, core);
    const link = await greet(core, [AUDIO_CAPTURE]);
    link.send(message("intent.acknowledge", { meaning: "done" }, "a-1"));
    await link.nextOfType("ack");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(speaker.samples).toBe(0);
  });
});

describe("its volume", () => {
  /** The loudest sample the sink played from `from` on. */
  const peak = (sink: RecordingSink, from = 0) =>
    sink.chunks.slice(from).reduce((loudest, chunk) => Math.max(loudest, ...chunk.map(Math.abs)), 0);

  /** The chime of `done` on a linked satellite, until the whole chime reached the sink: its loudest sample. */
  async function chime(link: CoreLink, sink: RecordingSink, id: string): Promise<number> {
    const from = sink.chunks.length;
    link.send(message("intent.acknowledge", { meaning: "done" }, id));
    let heard = -1;
    let since = 0;
    await until(() => {
      if (sink.samples !== heard) [heard, since] = [sink.samples, Date.now()];
      return sink.chunks.length > from && Date.now() - since > 200; // the chime is played in real time
    }, 3000);
    return peak(sink, from);
  }

  async function called(link: CoreLink, args: Record<string, unknown>, id: string) {
    link.send(message("intent.tool.call", { call_id: id, name: "volume", arguments: args }, id));
    return (await link.nextOfType("observation.tool.result")).payload as { output?: string; error?: string };
  }

  it("is a tool of every device with a speaker, of no other, and no application's tool takes its name", () => {
    const sent = (voice?: FakeVoice, tools: Tool[] = []) =>
      new Satellite({
        core: "http://c",
        manifest: Manifest.of(DEVICE),
        tokens: new MemoryTokenStore(),
        tools,
        ...(voice ? { voice } : {}),
      }).manifest;
    expect(sent(new FakeVoice()).names.has(TOOLS)).toBe(true);
    expect(sent(new FakeVoice()).tools).toEqual([VOLUME_TOOL]);
    expect(sent(new FakeVoice({ playback: false })).names.has(TOOLS)).toBe(false);
    expect(sent().tools).toEqual([]);
    const own: Tool = { ...VOLUME_TOOL, run: () => "louder" };
    expect(() => sent(new FakeVoice(), [own])).toThrow("the tool volume is the SDK's own");
    expect(() => sent(undefined, [own])).toThrow("the tool volume is the SDK's own");
  });

  it("changes what the speaker plays when the assistant calls it, and says the level now", async () => {
    const sink = new RecordingSink(16_000);
    const { core, satellite } = await start([], { voice: nodeVoice({ sink }) });
    const link = await greet(core, [TOOLS, AUDIO_PLAYBACK]);
    await until(() => satellite.connected);
    const loud = await chime(link, sink, "a-1");
    expect(await called(link, { change: "set", level: 50 }, "c-1")).toEqual({
      call_id: "c-1",
      output: "The volume is now 50.",
    });
    expect(await chime(link, sink, "a-2")).toBeCloseTo(loud / 2, -1);
    expect((await called(link, { change: "down" }, "c-2")).output).toBe("The volume is now 35.");
    expect((await called(link, { change: "set" }, "c-3")).error).toBe("invalid arguments: set needs a level");
    await called(link, { change: "set", level: 0 }, "c-4");
    expect(await chime(link, sink, "a-3")).toBe(0); // silence
    expect((await called(link, { change: "up", level: 90 }, "c-5")).output).toBe("The volume is now 15.");
    expect(satellite.volume).toBe(15);
  });

  it("plays at the level it had after a restart, the one the assistant or the application set", async () => {
    const tokens = new FileTokenStore(join(await mkdtemp(join(tmpdir(), "nestor-")), "state.json"));
    const core = await FakeCore.start<AudioSession>();
    const sinks: RecordingSink[] = [];
    const launch = () => {
      const sink = new RecordingSink(16_000);
      sinks.push(sink);
      const satellite = new Satellite({
        core: core.url,
        manifest: Manifest.of(DEVICE),
        tokens,
        voice: nodeVoice({ sink }),
        pairing: { display: () => {}, pollMs: 5 },
        backoffMs: [5, 20],
        logger: silent,
      });
      const stop = new AbortController();
      const done = satellite.run(stop.signal);
      const end = async () => {
        stop.abort();
        await done;
      };
      return { satellite, sink, stop: end };
    };
    try {
      const first = launch();
      const link = await greet(core, [TOOLS, AUDIO_PLAYBACK]);
      const loud = await chime(link, first.sink, "a-1");
      await called(link, { change: "set", level: 30 }, "c-1");
      await first.stop();

      const second = launch();
      const again = await greet(core, [TOOLS, AUDIO_PLAYBACK]);
      expect(second.satellite.volume).toBe(30);
      expect(await chime(again, second.sink, "a-2")).toBeCloseTo(loud * 0.3, -1);
      expect(await second.satellite.setVolume(140)).toBe(100); // a button pressed too long
      await second.stop();

      const third = launch();
      await greet(core, [TOOLS, AUDIO_PLAYBACK]);
      expect(third.satellite.volume).toBe(100);
      await third.stop();
    } finally {
      await core.stop();
    }
  });

  it("is not there to set without a speaker", () => {
    const satellite = new Satellite({
      core: "http://c",
      manifest: Manifest.of(DEVICE),
      tokens: new MemoryTokenStore(),
    });
    expect(satellite.volume).toBeNull();
    expect(() => satellite.setVolume(50)).toThrow(CapabilityNotAllowed);
  });
});
