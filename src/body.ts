/**
 * What a driver implements to carry out the core's intents. Every method is optional: implement
 * what the device can do.
 *
 * Calls come from the network loop and must return at once: keep the state, animate elsewhere.
 * Physical safety (limits, watchdogs) belongs to the driver and never depends on the link.
 */

import type { Use } from "./engaged.js";
import { describe, type Logger } from "./log.js";
import type { Behavior, Expression, Meaning } from "./protocol.js";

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
   * What occupies the device changed: the whole set now (`voice` awake for the assistant, with `conversation` once
   * the exchange goes on, a `call`, a `live` view, a `snapshot` being taken, a `tool` call running). Show that it is
   * busy while the set is not empty (a light, quick sign for `voice` alone; full attention for the rest), and rest
   * when it empties.
   */
  engaged?(uses: ReadonlySet<Use>): void;
  /**
   * What the assistant makes of the turn, without a word: `heard`, it heard and is at work (it may come again when
   * the answer is slow); `done`, a quick action asked aloud was done and nothing will be said; `failed`, it could not
   * answer and no words will come. A device with a speaker also plays the bundled voice's sound for it.
   */
  acknowledge?(meaning: Meaning): void;
}

/** Call the body: a failing body is the driver's bug, logged and never allowed to break the link. */
export function callBody(logger: Logger, action: () => void): void {
  try {
    action();
  } catch (error) {
    logger.warn(`the body failed: ${describe(error)}`);
  }
}
