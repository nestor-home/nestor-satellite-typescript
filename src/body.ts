/**
 * What a driver implements to carry out the core's intents. Every method is optional: implement
 * what the device can do.
 *
 * Calls come from the network loop and must return at once: keep the state, animate elsewhere.
 * Physical safety (limits, watchdogs) belongs to the driver and never depends on the link.
 */

import type { Use } from "./engaged.js";
import { describe, type Logger } from "./log.js";
import type { Attention, Behavior, Expression, Meaning } from "./protocol.js";

export interface Body {
  /** The assistant's attitude changed (idle, listening, thinking, speaking): show it until the next. */
  behavior?(behavior: Behavior): void;
  /** Perform an expression now: it arrives as the matching audio is played. Needs `expression.emotion`. */
  expression?(expression: Expression, intensity: number): void;
  /** A word is being played: a light speech accent. Needs `motion.head`. */
  beat?(): void;
  /**
   * Make the device noticed for a few seconds (blink, wiggle, chime, flash the screen), so a person
   * tells it apart from others: asked while it waits to be paired, and once paired
   * (`intent.identify`). A driver that implements it declares `device.identify`.
   */
  identify?(): void;
  /** The core was just heard from (a message or audio). A watchdog can rest the device when heartbeats stop. */
  heartbeat?(): void;
  /** The link to the core came up (welcomed) or went down. */
  connected?(up: boolean): void;
  /**
   * What occupies the device changed: the whole set now (`voice` awake for the assistant, a `call`, a `live` view,
   * a `snapshot` being taken, a `tool` call running). Show that it is busy while the set is not empty (a robot
   * raises its head), and rest when it empties.
   */
  engaged?(uses: ReadonlySet<Use>): void;
  /**
   * What the assistant makes of the turn, to show briefly and without a word: `heard`, it heard and is at work (a
   * thinking look; it may come again when the answer is slow); `done`, a quick action asked aloud was done and
   * nothing will be said (a nod, a light); `failed`, it could not answer and no words will come (a shake of the
   * head). A device with a speaker also plays the bundled voice's sound for it.
   */
  acknowledge?(meaning: Meaning): void;
  /**
   * How far to turn to the person while awake: `glance` as it wakes, just before `engaged` holds `voice` (a light,
   * quick sign: one request, then back to sleep), then `conversation` when the exchange goes on (full attention: head
   * up, following the person). Sleep ends it, through `engaged`; the next wake starts at `glance` again.
   */
  attention?(attention: Attention): void;
}

/** Call the body: a failing body is the driver's bug, logged and never allowed to break the link. */
export function callBody(logger: Logger, action: () => void): void {
  try {
    action();
  } catch (error) {
    logger.warn(`the body failed: ${describe(error)}`);
  }
}
