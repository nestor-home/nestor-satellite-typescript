/**
 * The gate on its own: its clock (W5), which the satellite's tests cannot wait out, and a driver's detector that
 * fails. The cycle itself is in `satellite.test.ts`.
 */

import { expect, it } from "vitest";
import { type Logger, Messages, quietLogger, type WakeWord } from "../src/index.js";
import { LISTEN_AFTER_MS, WakeGate } from "../src/wake.js";
import type { SatelliteMessage } from "../src/wire.js";

function gate(options: { word?: WakeWord; logger?: Logger; now?: () => number } = {}) {
  const sent: SatelliteMessage[] = [];
  const made = new WakeGate({
    send: (_capability, message) => sent.push(message) > 0,
    changed: () => {},
    unreachable: () => {},
    messages: new Messages("en"),
    logger: options.logger ?? quietLogger,
    word: options.word,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  made.pass(new Int16Array(320), 16_000);
  made.use("assistant");
  return { gate: made, sent };
}

it("hears nothing from a wake word that fails or says what the protocol cannot carry, and logs it", () => {
  const warn: string[] = [];
  const answers: (() => ReturnType<WakeWord["hear"]>)[] = [
    () => {
      throw new Error("the model crashed");
    },
    () => ({ word: "Nestor", score: 1.3 }),
    () => ({ word: "Nestor", score: 0.9 }),
  ];
  const word = {
    listen: async () => "keywords" as const,
    hear: () => (answers.shift() as () => ReturnType<WakeWord["hear"]>)(),
  };
  const { gate: listening, sent } = gate({ word, logger: { ...quietLogger, warn: (line) => warn.push(line) } });
  // the first frame was heard by gate(): the crash
  expect(listening.pass(new Int16Array(320), 16_000)).toEqual(new Int16Array(320)); // a score of 1.3
  expect([listening.state, sent]).toEqual(["asleep", []]);
  expect(warn).toHaveLength(2);
  listening.pass(new Int16Array(320), 16_000); // a word it can say
  expect(listening.state).toBe("awake");
});

/** 20 ms of the core's voice, and of its silence, as they are played. */
const voice = new Int16Array(320).fill(3000);
const hush = new Int16Array(320).fill(200);

it("does not count the voice of a call as the core's (W5)", () => {
  const { gate: listening, sent } = gate();
  listening.use("call");
  listening.played(voice);
  listening.use(null);
  listening.use("assistant");
  listening.handle({ type: "intent.listen" });
  expect([listening.state, sent]).toEqual(["asleep", []]);
});

it("does not count the core's silence as its voice (W5)", () => {
  const { gate: listening, sent } = gate();
  listening.played(hush);
  listening.handle({ type: "intent.listen" });
  expect([listening.state, sent]).toEqual(["asleep", []]);
  listening.played(voice);
  listening.handle({ type: "intent.listen" });
  expect(listening.state).toBe("awake");
});

it("listens when asked within 3 s of the core's voice, and not a moment later (W5)", () => {
  let now = 0;
  const { gate: listening, sent } = gate({ now: () => now });
  listening.played(voice);
  now = LISTEN_AFTER_MS + 1;
  listening.handle({ type: "intent.listen" });
  expect([listening.state, sent]).toEqual(["asleep", []]);
  listening.played(voice);
  now += LISTEN_AFTER_MS;
  listening.handle({ type: "intent.listen" });
  expect(listening.state).toBe("awake");
  expect(sent.map((m) => m.payload)).toEqual([{ by: "listen" }]);
});
