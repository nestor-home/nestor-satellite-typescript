/** The gate's own clock (W5), which the satellite's tests cannot wait out. The cycle itself is in `satellite.test.ts`. */

import { expect, it } from "vitest";
import { Messages, quietLogger } from "../src/index.js";
import { LISTEN_AFTER_MS, WakeGate } from "../src/wake.js";
import type { SatelliteMessage } from "../src/wire.js";

it("listens when asked within 3 s of the core's voice, and not a moment later (W5)", () => {
  let now = 0;
  const sent: SatelliteMessage[] = [];
  const gate = new WakeGate({
    send: (_capability, message) => sent.push(message) > 0,
    changed: () => {},
    unreachable: () => {},
    messages: new Messages("en"),
    logger: quietLogger,
    now: () => now,
  });
  gate.pass(new Int16Array(320), 16_000);
  gate.connect(true);
  gate.played();
  now = LISTEN_AFTER_MS + 1;
  gate.handle({ type: "intent.listen" });
  expect([gate.state, sent]).toEqual(["asleep", []]);
  gate.played();
  now += LISTEN_AFTER_MS;
  gate.handle({ type: "intent.listen" });
  expect(gate.state).toBe("awake");
  expect(sent.map((m) => m.payload)).toEqual([{ by: "listen" }]);
});
