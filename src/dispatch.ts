/**
 * What the satellite does with each message from the core: hand intents to the body (the
 * assistant's words to the text display, an update to the updater, media sessions and pictures to
 * the sessions, listening and sleeping to the microphone's gate, the household's wake word to the satellite,
 * tool calls to the device's tools, an acknowledgement to the body and its sound, attention to the satellite) and acknowledge them, take note
 * of the welcome and of the ICE servers the core gives last (R1). The link reports itself up to the body once it is welcomed.
 */

import { type Body, callBody } from "./body.js";
import { describe, type Logger, quietLogger } from "./log.js";
import type { Attention, Meaning } from "./protocol.js";
import {
  type AckMessage,
  ack,
  type IceServer,
  type MediaIntent,
  parse,
  type ToolCallIntent,
  type WakeIntent,
  type WakeSetting,
  type Welcome,
} from "./wire.js";

export type Outcome = "nothing" | "welcomed";

/** Shows the assistant's words; `final`: the last message of a turn. */
export type TextDisplay = (text: string, final: boolean) => void;

/** Where intents other than the body's go; each returns at once. */
export interface Handlers {
  readonly logger?: Logger;
  /** `intent.text`. */
  readonly display?: TextDisplay | undefined;
  /** `intent.update`. */
  readonly update?: (version: string) => void;
  /** Media intents, with their id (a picture names the intent it answers). */
  readonly media?: (id: string, intent: MediaIntent) => void;
  /** `intent.listen` and `intent.sleep`, for the microphone's gate. */
  readonly wake?: (intent: WakeIntent) => void;
  /** `intent.wake_word`: the household's word to listen for. */
  readonly wakeWord?: (setting: WakeSetting) => void;
  /** `intent.tool.call`: one of the device's tools to run. */
  readonly tool?: (intent: ToolCallIntent) => void;
  /**
   * `intent.attention`: how far the awake device turns to the person. Not the body's directly: only what counts the
   * wakes knows whether it still applies (`Engagement.attend`).
   */
  readonly attention?: (attention: Attention) => void;
  /** `intent.acknowledge`, besides the body's: the bundled voice's sound for its meaning. */
  readonly acknowledge?: (meaning: Meaning) => void;
}

export class Dispatcher {
  welcome: Welcome | null = null;
  /** The ICE servers the core gave last on this link (`welcome.ice`, then each `intent.ice`): every new connection's (R1). */
  ice: readonly IceServer[] = [];
  /** Settles when an `intent.ice` replaces `ice`; read it again after. */
  iceChanged: Promise<void>;
  private iceChange: () => void = () => {};
  private readonly logger: Logger;

  constructor(
    private readonly body: Body,
    private readonly reply: (message: AckMessage) => void,
    private readonly handlers: Handlers = {},
  ) {
    this.logger = handlers.logger ?? quietLogger;
    this.iceChanged = this.nextIce();
  }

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
      this.ice = message.ice;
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
        this.call(() => this.handlers.display?.(message.text, message.final));
        break;
      case "intent.update":
        this.call(() => this.handlers.update?.(message.version));
        break;
      case "intent.media.open":
      case "intent.media.close":
      case "intent.media.snapshot":
        this.call(() => this.handlers.media?.(received.id, message));
        break;
      case "intent.listen":
      case "intent.sleep":
        this.call(() => this.handlers.wake?.(message));
        break;
      case "intent.tool.call":
        this.call(() => this.handlers.tool?.(message));
        break;
      case "intent.attention":
        this.call(() => this.handlers.attention?.(message.attention));
        break;
      case "intent.acknowledge":
        this.call(() => this.body.acknowledge?.(message.meaning));
        this.call(() => this.handlers.acknowledge?.(message.meaning));
        break;
      case "intent.ice":
        this.ice = message.servers;
        this.iceChange();
        this.iceChanged = this.nextIce();
        break;
      case "intent.wake_word":
        this.call(() => {
          const { type: _, ...setting } = message;
          this.handlers.wakeWord?.(setting);
        });
        break;
    }
    this.reply(ack(received.id)); // received, whatever the body made of it
    return "nothing";
  }

  private nextIce(): Promise<void> {
    return new Promise((resolve) => {
      this.iceChange = resolve;
    });
  }

  private call(action: () => void): void {
    callBody(this.logger, action);
  }
}
