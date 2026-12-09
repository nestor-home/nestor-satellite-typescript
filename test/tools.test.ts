/** The device's tools: every call answered once, whatever its handler does. The link's part is in satellite.test.ts. */

import { afterEach, describe, expect, it, vi } from "vitest";
import { Engagement } from "../src/engaged.js";
import { Messages, quietLogger, TOOL_TIMEOUT_MS, type Tool, type Use, type wire } from "../src/index.js";
import { DeviceTools } from "../src/tools.js";

const LOOK: Tool = {
  name: "look_toward",
  description: "Turn the robot's head toward a direction of the room.",
  parameters: {
    type: "object",
    properties: { direction: { enum: ["left", "right"] } },
    required: ["direction"],
  },
  risk: "write",
  run: ({ direction }) => `turned ${String(direction)}`,
};

function setup(...tools: Tool[]) {
  const sent: wire.SatelliteMessage[] = [];
  const engaged: Use[][] = [];
  const device = new DeviceTools({
    tools: tools.length === 0 ? [LOOK] : tools,
    engagement: new Engagement((uses) => engaged.push([...uses])),
    messages: new Messages("en"),
    logger: quietLogger,
  });
  const link = new AbortController();
  const call = (name: string, args: Record<string, unknown>, callId = "c-1") =>
    device.call({ type: "intent.tool.call", callId, name, arguments: args }, (m) => sent.push(m) > 0, link.signal);
  const payloads = () => sent.map((m) => m.payload);
  return { call, sent, payloads, engaged, link };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe("a tool call", () => {
  it("runs the handler with its arguments and sends what it returned, the device engaged meanwhile", async () => {
    const { call, payloads, engaged } = setup();
    call("look_toward", { direction: "left" });
    expect(engaged).toEqual([["tool"]]);
    await vi.waitFor(() => expect(payloads()).toEqual([{ call_id: "c-1", output: "turned left" }]));
    expect(engaged).toEqual([["tool"], []]);
  });

  it.each([
    ["a tool it does not offer", "dance", { direction: "left" }, "this device has no tool dance"],
    ["arguments its schema refuses", "look_toward", { direction: "behind" }, "invalid arguments"],
    ["missing arguments", "look_toward", {}, "invalid arguments"],
  ])("fails on %s, without running anything", async (_case, name, args, error) => {
    const run = vi.fn(() => "turned");
    const { call, payloads } = setup({ ...LOOK, run });
    call(name, args);
    await vi.waitFor(() => expect(payloads()).toHaveLength(1));
    expect(payloads()[0]).toMatchObject({ call_id: "c-1", error: expect.stringContaining(error) });
    expect(run).not.toHaveBeenCalled();
  });

  it("says why the handler failed, cut to 500 characters, and cuts a long output to 8,000", async () => {
    const { call, payloads, sent } = setup(
      {
        ...LOOK,
        run: () => {
          throw new Error(`servo jammed ${"!".repeat(600)}`);
        },
      },
      { ...LOOK, name: "talk", run: async () => "é".repeat(9000) },
    );
    call("look_toward", { direction: "left" }, "c-1");
    call("talk", { direction: "left" }, "c-2");
    await vi.waitFor(() => expect(payloads()).toHaveLength(2));
    const byCall = (id: string) => sent.find((m) => (m.payload as { call_id?: string }).call_id === id)?.payload;
    const failed = byCall("c-1") as { error: string };
    const long = byCall("c-2") as { output: string };
    expect(failed.error.startsWith("servo jammed")).toBe(true);
    expect([...failed.error]).toHaveLength(500);
    expect([...long.output]).toHaveLength(8000);
  });

  it("gives up on a handler that has not finished in time, and stops it", async () => {
    vi.useFakeTimers();
    let stopped = false;
    const { call, payloads, engaged } = setup({
      ...LOOK,
      run: (_args, signal) =>
        new Promise<string>(() => {
          signal.addEventListener("abort", () => {
            stopped = true;
          });
        }),
    });
    call("look_toward", { direction: "left" });
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS - 1);
    expect(payloads()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(payloads()).toEqual([{ call_id: "c-1", error: "did not finish within 9 s" }]);
    expect(stopped).toBe(true);
    expect(engaged).toEqual([["tool"], []]);
  });

  it("is stopped when the link ends, and answers nothing then", async () => {
    let stopped = false;
    const { call, sent, engaged, link } = setup({
      ...LOOK,
      run: (_args, signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => {
            stopped = true;
            resolve("too late");
          });
        }),
    });
    call("look_toward", { direction: "left" });
    link.abort();
    await settled();
    expect(stopped).toBe(true);
    expect(sent).toEqual([]);
    expect(engaged).toEqual([["tool"], []]);
  });

  it("runs once when the core sends it twice", async () => {
    const run = vi.fn(() => "turned");
    const { call, payloads } = setup({ ...LOOK, run });
    call("look_toward", { direction: "left" });
    call("look_toward", { direction: "left" });
    await vi.waitFor(() => expect(payloads()).toHaveLength(1));
    await settled();
    expect(run).toHaveBeenCalledOnce();
    expect(payloads()).toHaveLength(1);
  });
});
