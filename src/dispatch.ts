/**
 * What the satellite does with each message from the core: hand intents to the body (the
 * assistant's words to the text display, an update to the updater, media sessions and pictures to
 * the sessions, listening and sleeping to the microphone's gate, the household's wake word to the satellite) and
 * acknowledge them, take note of the welcome. The link
 * reports itself up to the body once it is welcomed.
 */

import { type Body, callBody } from "./body.js";
import { describe, type Logger, quietLogger } from "./log.js";
import {
  type AckMessage,
  ack,
  type MediaIntent,
  parse,
  type WakeIntent,
  type WakeSetting,
  type Welcome,
} from "./wire.js";

export type Outcome = "nothing" | "welcomed";

/** Shows the assistant's words; `final`: the last message of a turn. */
export type TextDisplay = (text: string, final: boolean) => void;

export class Dispatcher {
  welcome: Welcome | null = null;

  constructor(
    private readonly body: Body,
    private readonly reply: (message: AckMessage) => void,
    private readonly logger: Logger = quietLogger,
    private readonly display?: TextDisplay,
    private readonly update?: (version: string) => void,
    /** Media intents, with their id (a picture names the intent it answers); returns at once. */
    private readonly media?: (id: string, intent: MediaIntent) => void,
    /** `intent.listen` and `intent.sleep`, for the microphone's gate; returns at once. */
    private readonly wake?: (intent: WakeIntent) => void,
    /** `intent.wake_word`: the household's word to listen for; returns at once. */
    private readonly wakeWord?: (setting: WakeSetting) => void,
  ) {}

  handle(raw: string): Outcome {
    let received: ReturnType<typeof parse>;
    try {
      received = parse(JSON.parse(raw));
    } catch (error) {
      this.logger.warn(`ignoring an off-contract message from the core: ${describe(error)}`);
      return "nothing";
    }
    this.call(() => this.body.heartbeat?.());
    const message = received.message;
    if (message === null) return "nothing"; // a newer message type: nothing to acknowledge
    if (message.type === "welcome") {
      this.welcome = message;
      return "welcomed";
    }
    switch (message.type) {
      case "intent.behavior":
        this.call(() => this.body.behavior?.(message.behavior));
        break;
      case "intent.expression":
        this.call(() => this.body.expression?.(message.expression, message.intensity));
        break;
      case "intent.beat":
        this.call(() => this.body.beat?.());
        break;
      case "intent.identify":
        this.call(() => this.body.identify?.());
        break;
      case "intent.text":
        this.call(() => this.display?.(message.text, message.final));
        break;
      case "intent.update":
        this.call(() => this.update?.(message.version));
        break;
      case "intent.media.open":
      case "intent.media.close":
      case "intent.media.snapshot":
        this.call(() => this.media?.(received.id, message));
        break;
      case "intent.listen":
      case "intent.sleep":
        this.call(() => this.wake?.(message));
        break;
      case "intent.wake_word":
        this.call(() => {
          const { type: _, ...setting } = message;
          this.wakeWord?.(setting);
        });
        break;
    }
    this.reply(ack(received.id)); // received, whatever the body made of it
    return "nothing";
  }

  private call(action: () => void): void {
    callBody(this.logger, action);
  }
}
