/**
 * What occupies the device now, for its body to show (a robot raises its head while anything does): the
 * assistant's voice awake, a call, a live view, a still picture being taken, a tool call running. The SDK counts
 * them itself; the driver only hears the whole set each time it changes (`Body.engaged`).
 */

/**
 * - `voice`: awake, its microphone goes to the assistant;
 * - `call`: a person calls through it;
 * - `live`: a person watches through its camera;
 * - `snapshot`: a still picture is being taken;
 * - `tool`: the assistant's call to one of its tools runs.
 */
export const USES = ["voice", "call", "live", "snapshot", "tool"] as const;
export type Use = (typeof USES)[number];

/** Counts each use (several calls, sessions or pictures at once) and says the set when it changes. */
export class Engagement {
  private readonly counts = new Map<Use, number>();

  /** `changed` returns at once. */
  constructor(private readonly changed: (uses: ReadonlySet<Use>) => void) {}

  /** What occupies the device now. */
  get uses(): ReadonlySet<Use> {
    return new Set(USES.filter((use) => this.counts.has(use)));
  }

  /** One more of each of `uses`. */
  begin(...uses: Use[]): void {
    let changed = false;
    for (const use of uses) {
      const count = this.counts.get(use) ?? 0;
      this.counts.set(use, count + 1);
      changed ||= count === 0;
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
        changed = true;
      }
    }
    if (changed) this.changed(this.uses);
  }
}
