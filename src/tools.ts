/**
 * The device's own tools (`device.tools`): the assistant calls them in the conversations held through the device
 * (`intent.tool.call`), and the SDK answers each call with `observation.tool.result`, whatever the handler does:
 *
 * - the arguments are checked against the tool's JSON Schema before it runs; a mismatch is an `error`;
 * - a handler that throws gives its message as the `error`, cut to 500 characters; its text is cut to 8,000;
 * - a handler that has not finished within `TOOL_TIMEOUT_MS` is an `error` (the core waits a little longer), and
 *   its signal aborts, as it does when the link ends (nothing is sent then);
 * - a tool the device does not offer is an `error`.
 *
 * While a call runs, the device is engaged (`tool`).
 */

import { Validator } from "@cfworker/json-schema";
import type { Engagement } from "./engaged.js";
import type { Messages } from "./i18n.js";
import { describe, type Logger } from "./log.js";
import type { ToolSpec } from "./protocol.js";
import { type SatelliteMessage, type ToolCallIntent, type ToolOutcome, toolResult } from "./wire.js";

/** How long a handler has: the core gives up a second later. */
export const TOOL_TIMEOUT_MS = 9000;

/**
 * A tool the device offers the assistant: what it does (for the model, in English), its arguments as a JSON Schema
 * of an object, whether it only reads the world or changes it, and the handler that carries it out.
 *
 *     const nod: Tool = {
 *       name: "nod",
 *       description: "Nod the robot's head, to say yes without words.",
 *       parameters: { type: "object", properties: { times: { type: "integer", minimum: 1, maximum: 3 } } },
 *       risk: "write",
 *       run: async ({ times }, signal) => { await robot.nod(Number(times ?? 1), signal); return "nodded"; },
 *     };
 */
export interface Tool extends ToolSpec {
  /**
   * Carry the call out with its arguments, already checked against `parameters`: what it found or did, as text
   * for the model. Throw to say why it failed. Stop when `signal` aborts (it took too long, or the link ended).
   */
  run(args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<string> | string;
}

interface Checked {
  readonly tool: Tool;
  readonly validator: Validator;
}

export interface DeviceToolsOptions {
  readonly tools: readonly Tool[];
  readonly engagement: Engagement;
  readonly messages: Messages;
  readonly logger: Logger;
}

/** The tools a satellite offers, and the calls running on them. */
export class DeviceTools {
  private readonly byName: ReadonlyMap<string, Checked>;
  /** Calls running now, by id: a call sent twice runs once. */
  private readonly running = new Set<string>();

  constructor(private readonly options: DeviceToolsOptions) {
    this.byName = new Map(
      options.tools.map((tool) => [tool.name, { tool, validator: new Validator(tool.parameters, "2020-12") }]),
    );
  }

  /** Carry out a call and send its result, unless `link` aborted first (the link ended). Returns at once. */
  call(intent: ToolCallIntent, send: (message: SatelliteMessage) => boolean, link: AbortSignal): void {
    const { callId } = intent;
    if (this.running.has(callId)) return;
    this.running.add(callId);
    this.options.engagement.begin("tool");
    void this.outcome(intent, link)
      .then((outcome) => {
        if (link.aborted) return; // nobody to answer
        if ("error" in outcome) {
          const error = outcome.error;
          this.options.logger.warn(this.options.messages.format("tool-failed", { name: intent.name, error }));
        }
        send(toolResult(callId, outcome));
      })
      .finally(() => {
        this.running.delete(callId);
        this.options.engagement.end("tool");
      });
  }

  private async outcome(intent: ToolCallIntent, link: AbortSignal): Promise<ToolOutcome> {
    const checked = this.byName.get(intent.name);
    if (checked === undefined) return { error: `this device has no tool ${intent.name}` };
    const verdict = checked.validator.validate(intent.arguments);
    if (!verdict.valid) {
      const reasons = verdict.errors.map((unit) => `${unit.instanceLocation}: ${unit.error}`);
      return { error: `invalid arguments: ${reasons.join("; ")}` };
    }
    const stop = new AbortController();
    const abort = () => stop.abort();
    link.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ToolOutcome>((resolve) => {
      timer = setTimeout(() => {
        resolve({ error: `did not finish within ${TOOL_TIMEOUT_MS / 1000} s` }); // before the abort says otherwise
        stop.abort();
      }, TOOL_TIMEOUT_MS);
      stop.signal.addEventListener("abort", () => resolve({ error: "the link ended" }), { once: true });
    });
    const ran = (async (): Promise<ToolOutcome> => {
      try {
        const output: unknown = await checked.tool.run(intent.arguments, stop.signal);
        if (typeof output !== "string") return { error: `the tool gave ${typeof output}, not text` };
        return { output };
      } catch (error) {
        return { error: describe(error) || "the tool failed" };
      }
    })();
    try {
      return await Promise.race([ran, late]);
    } finally {
      clearTimeout(timer);
      link.removeEventListener("abort", abort);
    }
  }
}
