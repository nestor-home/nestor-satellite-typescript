/**
 * What occupies the device now, for its body to show (a robot raises its head while anything does): the
 * assistant's voice awake, a call, a live view, a still picture being taken, a tool call running. The SDK counts
 * them itself; the driver only hears the whole set each time it changes (`Body.engaged`), and, while the voice is
 * awake, how far to turn to the person (`Body.attention`).
 */

import type { Attention } from "./protocol.js";

/**
 * - `voice`: awake, its microphone goes to the assistant;
 * - `call`: a person calls through it;
 * - `live`: a person watches through its camera;
 * - `snapshot`: a still picture is being taken;
 * - `tool`: the assistant's call to one of its tools runs.
 */
export const USES = ["voice", "call", "live", "snapshot", "tool"] as const;
export type Use = (typeof USES)[number];

/**
 * Counts each use (several calls, sessions or pictures at once) and says the set when it changes. Every wake (`voice`
 * begins) starts at a glance, said just before the set.
 */
export class Engagement {
  private readonly counts = new Map<Use, number>();
  private idlers: (() => void)[] = [];
  /** Awake, how far the device turns to the person; `null` asleep. */
  private attention: Attention | null = null;

  /** `changed` and `attended` return at once. */
  constructor(
    private readonly changed: (uses: ReadonlySet<Use>) => void,
    private readonly attended: (attention: Attention) => void = () => {},
  ) {}

  /** `intent.attention`: said when it changes while awake; asleep, it no longer applies. */
  attend(attention: Attention): void {
    if (this.attention === null || this.attention === attention) return;
    this.attention = attention;
    this.attended(attention);
  }

  /** What occupies the device now. */
  get uses(): ReadonlySet<Use> {
    return new Set(USES.filter((use) => this.counts.has(use)));
  }

  /** Settles once nothing occupies the device: at once when nothing does. */
  idle(): Promise<void> {
    if (this.counts.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idlers.push(resolve));
  }

  /** One more of each of `uses`. */
  begin(...uses: Use[]): void {
    let changed = false;
    let woke = false;
    for (const use of uses) {
      const count = this.counts.get(use) ?? 0;
      this.counts.set(use, count + 1);
      changed ||= count === 0;
      woke ||= use === "voice" && count === 0;
    }
    if (woke) {
      this.attention = "glance";
      this.attended("glance"); // counted first: the body may end the wake from here
    }
    if (changed) this.changed(this.uses);
  }

  /** One of each of `uses` is over. */
  end(...uses: Use[]): void {
    let changed = false;
    for (const use of uses) {
      const count = this.counts.get(use) ?? 0;
      if (count > 1) this.counts.set(use, count - 1);
      else if (count === 1) {
        this.counts.delete(use);
        if (use === "voice") this.attention = null;
        changed = true;
      }
    }
    if (!changed) return;
    this.changed(this.uses);
    if (this.counts.size > 0) return;
    const idlers = this.idlers;
    this.idlers = [];
    for (const resolve of idlers) resolve();
  }
}
