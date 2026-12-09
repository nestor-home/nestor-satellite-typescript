/**
 * The device's own tools (`device.tools`): the assistant calls them in the conversations held through the device
 * (`intent.tool.call`), and the SDK answers each call exactly once with `observation.tool.result`, whatever happens:
 *
 * - each tool's parameters are checked against the JSON Schema meta-schema when the satellite is built;
 * - the arguments are checked against the tool's schema before it runs; a mismatch, or a schema that cannot be
 *   checked (a `$ref` that leads nowhere), is an `error`;
 * - a handler that throws gives its message as the `error`, cut to 500 characters; its text is cut to 8,000;
 * - a handler that has not finished within `TOOL_TIMEOUT_MS` is an `error` (the core waits a little longer), and
 *   its signal aborts, as it does when the link ends (nothing is sent then);
 * - a tool the device does not offer, or a call while the household does not allow `device.tools`, is an `error`.
 *
 * While a handler runs, until it really ends (even past its timeout), the device is engaged (`tool`).
 */

import { type OutputUnit, Validator } from "@cfworker/json-schema";
import type { Engagement } from "./engaged.js";
import type { Messages } from "./i18n.js";
import { describe, type Logger } from "./log.js";
import { META_SCHEMAS } from "./metaschema.js";
import { ProtocolError, type ToolSpec } from "./protocol.js";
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

const META = "https://json-schema.org/draft/2020-12/schema";
let meta: Validator | null = null;

/**
 * The meta-schema, built once. This validator knows no `$dynamicRef`: the meta-schema's own (`#meta`, always the
 * meta-schema itself when nothing extends it) become `$ref`s to it.
 */
function metaSchema(): Validator {
  if (meta !== null) return meta;
  const statically = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(statically);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => (key === "$dynamicRef" ? ["$ref", META] : [key, statically(inner)])),
    );
  };
  const [schema, ...vocabularies] = META_SCHEMAS.map((each) => statically(each) as Record<string, unknown>);
  const validator = new Validator(schema ?? {}, "2020-12", false);
  for (const vocabulary of vocabularies) validator.addSchema(vocabulary);
  meta = validator;
  return validator;
}

const reasons = (errors: readonly OutputUnit[]) => errors.map((unit) => `${unit.instanceLocation}: ${unit.error}`);

/** The tools a satellite offers, and the calls running on them. */
export class DeviceTools {
  private readonly byName: ReadonlyMap<string, Checked>;
  /** Calls answered or running now, by id: a call sent twice runs once. */
  private readonly running = new Set<string>();

  /** Throws a `ProtocolError` when a tool's parameters are not a JSON Schema. */
  constructor(private readonly options: DeviceToolsOptions) {
    this.byName = new Map(
      options.tools.map((tool) => {
        const verdict = metaSchema().validate(tool.parameters);
        if (!verdict.valid) {
          // The deepest reason last: the one that says what is wrong.
          const why = reasons(verdict.errors).at(-1);
          throw new ProtocolError(`tool ${tool.name}: its parameters are not a JSON Schema (${why})`);
        }
        return [tool.name, { tool, validator: new Validator(tool.parameters, "2020-12") }];
      }),
    );
  }

  /**
   * Answer a call, once: carry it out when `allowed` (the household allows `device.tools`), and send its result
   * unless `link` aborted first (the link ended). Returns at once.
   */
  call(
    intent: ToolCallIntent,
    send: (message: SatelliteMessage) => boolean,
    link: AbortSignal,
    allowed: boolean,
  ): void {
    const { callId, name } = intent;
    if (this.running.has(callId)) return;
    this.running.add(callId);
    let answered = false;
    const answer = (outcome: ToolOutcome) => {
      if (answered || link.aborted) return; // once; after the link ended, nobody to answer
      answered = true;
      if ("error" in outcome) {
        this.options.logger.warn(this.options.messages.format("tool-failed", { name, error: outcome.error }));
      }
      send(toolResult(callId, outcome));
    };
    const checked = this.check(intent, allowed);
    if ("error" in checked) {
      answer(checked);
      this.running.delete(callId);
      return;
    }
    this.options.engagement.begin("tool");
    const stop = new AbortController();
    const abort = () => stop.abort();
    link.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      answer({ error: `did not finish within ${TOOL_TIMEOUT_MS / 1000} s` });
      stop.abort();
    }, TOOL_TIMEOUT_MS);
    void (async () => {
      try {
        const output: unknown = await checked.tool.run(intent.arguments, stop.signal);
        answer(typeof output === "string" ? { output } : { error: `the tool gave ${typeof output}, not text` });
      } catch (error) {
        answer({ error: describe(error) || "the tool failed" });
      }
    })().finally(() => {
      // Only once the handler really ended, even long after its timeout: the device was busy until then.
      clearTimeout(timer);
      link.removeEventListener("abort", abort);
      this.running.delete(callId);
      this.options.engagement.end("tool");
    });
  }

  /** The tool to run, its arguments checked; or why the call is refused. */
  private check(intent: ToolCallIntent, allowed: boolean): Checked | { readonly error: string } {
    if (!allowed) return { error: "this device's tools are not allowed" };
    const checked = this.byName.get(intent.name);
    if (checked === undefined) return { error: `this device has no tool ${intent.name}` };
    try {
      const verdict = checked.validator.validate(intent.arguments);
      return verdict.valid ? checked : { error: `invalid arguments: ${reasons(verdict.errors).join("; ")}` };
    } catch (error) {
      return { error: `invalid arguments: ${describe(error)}` }; // the schema itself cannot be checked
    }
  }
}
