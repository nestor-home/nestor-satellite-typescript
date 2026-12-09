/**
 * The device's volume, a tool of the SDK: offered to the assistant by every device that plays audio
 * (`audio.playback`), never by the application, which reads and sets the same level (a hardware button). The level,
 * 0 (silence) to 100 (the sound as it is, by default), is a gain on everything the device plays, kept in the
 * `TokenStore` beside the token: a restarted device plays at the level it had. The name, texts and step are the same
 * in the Python and Rust SDKs: change them in all three or none.
 */

import type { Messages } from "./i18n.js";
import { describe, type Logger } from "./log.js";
import type { ToolSpec } from "./protocol.js";
import { DEFAULT_VOLUME, type TokenStore } from "./tokens.js";
import type { Tool } from "./tools.js";

/** How far `up` and `down` move the level. */
export const VOLUME_STEP = 15;

/** The tool, as the manifest declares it. */
export const VOLUME_TOOL: ToolSpec = Object.freeze({
  name: "volume",
  description: "Turn this device's sound up or down, or set it to a level from 0 to 100.",
  // Not frozen: the validator marks the schema it compiles.
  parameters: {
    type: "object",
    properties: {
      change: { type: "string", enum: ["up", "down", "set"] },
      level: { type: "integer", minimum: 0, maximum: 100 },
    },
    required: ["change"],
    additionalProperties: false,
  },
  risk: "write",
});

export interface VolumeOptions {
  readonly store: TokenStore;
  readonly core: string;
  readonly device: string;
  /** Play at this level from now on. */
  readonly apply: (level: number) => void;
  readonly messages: Messages;
  readonly logger: Logger;
}

/** The level a device plays at: loaded from its store, set by the assistant or the application, kept. */
export class Volume {
  private current = DEFAULT_VOLUME;
  /** Set since it was built: what the store holds then is older. */
  private changed = false;

  constructor(private readonly options: VolumeOptions) {}

  get level(): number {
    return this.current;
  }

  /** The level kept for this device, applied; unless one was set meanwhile. */
  async load(): Promise<void> {
    const { store, core, device } = this.options;
    let kept: number;
    try {
      kept = await store.volume(core, device);
    } catch (error) {
      this.options.logger.debug(`reading the volume: ${describe(error)}`);
      return;
    }
    if (this.changed) return;
    this.current = kept;
    this.options.apply(kept);
  }

  /** Play at `level` (rounded, and kept between 0 and 100) and keep it: the level now. */
  async set(level: number): Promise<number> {
    const now = Math.round(Math.min(100, Math.max(0, Number.isFinite(level) ? level : this.current)));
    this.changed = true;
    this.current = now;
    this.options.apply(now);
    const { store, core, device } = this.options;
    try {
      await store.keepVolume(core, device, now);
    } catch (error) {
      this.options.logger.warn(this.options.messages.format("volume-not-kept", { level: now, error: describe(error) }));
    }
    return now;
  }

  /** The tool the assistant calls. */
  tool(): Tool {
    return {
      ...VOLUME_TOOL,
      run: async ({ change, level }) => {
        let wanted: number;
        if (change === "set") {
          if (typeof level !== "number") throw new Error("invalid arguments: set needs a level");
          wanted = level;
        } else {
          wanted = this.current + (change === "up" ? VOLUME_STEP : -VOLUME_STEP);
        }
        return `The volume is now ${await this.set(wanted)}.`;
      },
    };
  }
}
