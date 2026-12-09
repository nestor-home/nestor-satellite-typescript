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
  const call = (name: string, args: Record<string, unknown>, callId = "c-1", allowed = true) =>
    device.call(
      { type: "intent.tool.call", callId, name, arguments: args },
      (m) => sent.push(m) > 0,
      link.signal,
      allowed,
    );
  const payloads = () => sent.map((m) => m.payload);
  return { call, sent, payloads, engaged, link };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe("a tool's parameters", () => {
  it.each([
    ["a type that does not exist", { type: "object", properties: { direction: { type: "direction" } } }],
    ["a pattern that is no regular expression", { type: "object", properties: { direction: { pattern: "(" } } }],
    ["a bound that is no number", { type: "object", properties: { times: { minimum: "one" } } }],
  ])("are refused when they are not a JSON Schema: %s", (_case, parameters) => {
    expect(() => setup({ ...LOOK, parameters })).toThrow(/look_toward: its parameters are not a JSON Schema/);
  });

  it("are accepted when they are one, however rich", () => {
    const parameters = {
      type: "object",
      properties: {
        direction: { $ref: "#/$defs/direction" },
        speed: { type: "number", exclusiveMinimum: 0, maximum: 1 },
        label: { type: "string", pattern: "^[a-z]+$" },
      },
      $defs: { direction: { enum: ["left", "right"] } },
      additionalProperties: false,
      anyOf: [{ required: ["direction"] }, { not: { required: ["speed"] } }],
    };
    expect(() => setup({ ...LOOK, parameters })).not.toThrow();
  });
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
    ["a tool it does not offer", "dance", { direction: "left" }, true, "this device has no tool dance"],
    ["arguments its schema refuses", "look_toward", { direction: "behind" }, true, "invalid arguments"],
    ["missing arguments", "look_toward", {}, true, "invalid arguments"],
    ["tools the household did not allow", "look_toward", { direction: "left" }, false, "tools are not allowed"],
  ])("fails on %s, without running anything nor engaging the device", async (_case, name, args, allowed, error) => {
    const run = vi.fn(() => "turned");
    const { call, payloads, engaged } = setup({ ...LOOK, run });
    call(name, args, "c-1", allowed);
    await vi.waitFor(() => expect(payloads()).toHaveLength(1));
    expect(payloads()[0]).toMatchObject({ call_id: "c-1", error: expect.stringContaining(error) });
    expect(run).not.toHaveBeenCalled();
    expect(engaged).toEqual([]);
  });

  it("fails on a schema that cannot be checked, answering all the same", async () => {
    const lost: Tool = {
      ...LOOK,
      parameters: { type: "object", properties: { direction: { $ref: "#/$defs/direction" } } },
    };
    const { call, payloads } = setup(lost);
    call("look_toward", { direction: "left" });
    await vi.waitFor(() => expect(payloads()).toHaveLength(1));
    expect(payloads()[0]).toMatchObject({ call_id: "c-1", error: expect.stringMatching(/^invalid arguments: /) });
  });

  it("says the tool failed when its handler throws nothing it can tell", async () => {
    const { call, payloads } = setup({
      ...LOOK,
      run: () => {
        throw new Error();
      },
    });
    call("look_toward", { direction: "left" });
    await vi.waitFor(() => expect(payloads()).toEqual([{ call_id: "c-1", error: "the tool failed" }]));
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

  it("gives up on a handler that has not finished in time and stops it, the device engaged until it ends", async () => {
    vi.useFakeTimers();
    let stopped = false;
    const { call, payloads, engaged } = setup({
      ...LOOK,
      run: (_args, signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => {
            stopped = true;
            setTimeout(() => resolve("turned, late"), 2000); // a servo takes its time to stop
          });
        }),
    });
    call("look_toward", { direction: "left" });
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS - 1);
    expect(payloads()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(payloads()).toEqual([{ call_id: "c-1", error: "did not finish within 9 s" }]);
    expect(stopped).toBe(true);
    expect(engaged).toEqual([["tool"]]); // still moving
    await vi.advanceTimersByTimeAsync(2000);
    expect(engaged).toEqual([["tool"], []]);
    expect(payloads()).toHaveLength(1); // answered once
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
