/**
 * `nestor-satellite run`: this machine's microphone and speaker, or its terminal, as a satellite of a
 * Nestor core.
 *
 *     nestor-satellite run --core http://nestor.local:8471 --room salon
 *     NESTOR_PAIRING_URI=nestor+http://nestor.local:8471/?code=K7QF2M9X nestor-satellite run --room salon
 *     nestor-satellite run --core http://nestor.local:8471 --room bureau --text --no-voice
 *     nestor-satellite run --core http://nestor.local:8471 --room salon --enter-to-talk
 *     nestor-satellite run --core http://nestor.local:8471 --room salon --wake-word "Richie" --wake-variants "Ritchie,Richi"
 *
 * With an enrollment code (`--pairing-uri`, `--pairing-code`, or the same in `NESTOR_PAIRING_URI`,
 * `NESTOR_PAIRING_CODE`), the first run pairs at once; without one, it says a device code to type in
 * Nestor on its speaker (the bundled voice) and logs it. The token is then kept in `~/.config/nestor-satellite/<id>.json`. Audio goes through a recorder and a player command
 * (`arecord`/`aplay` on Linux, SoX's `rec`/`play` on macOS) exchanging raw 48 kHz s16le mono PCM.
 * Its microphone goes to Nestor only once woken: by the household's word when the optional `sherpa-onnx`
 * package is installed (`@nestor-home/satellite/keywords`; `--wake-word`, `--wake-variants` and `--wake-sensitivity`
 * until Nestor gives its word), with
 * `--enter-to-talk` by an empty line (another cuts it off), and right after a question Nestor asks aloud.
 * Its speaker plays a short sound when Nestor acknowledges a turn: a soft cue when it heard and is at work
 * (`--no-heard-cue` turns it off), a chime when a quick action was done, a low tone when it could not answer.
 */

import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import type { Voice } from "../audio.js";
import { Messages } from "../i18n.js";
import { type KeywordWakeWord, keywordWakeWord, loadSherpa, sileroVad } from "../keywords/index.js";
import { describe, type Logger } from "../log.js";
import { Manifest, MEANINGS, type Meaning, ProtocolError } from "../protocol.js";
import { CapabilityNotAllowed, Satellite } from "../satellite.js";
import { SDK_VERSION } from "../version.js";
import type { VoiceActivity } from "../wake.js";
import { DEFAULT_WAKE_SENSITIVITY, MAX_WAKE_VARIANTS, MAX_WAKE_WORD } from "../wire.js";
import { type AudioSink, type AudioSource, CommandSink, CommandSource, DiscardSink, SilenceSource } from "./audio.js";
import { type Environment, languagesFromEnv, PAIRING_CODE_ENV, PAIRING_URI_ENV, readProvisioning } from "./env.js";
import { FileTokenStore } from "./tokens.js";
import { nodeVoice } from "./webrtc.js";

const RATE = 48_000;
const RAW = `-t raw -b 16 -e signed-integer -c 1 -r ${RATE}`;
export const DEFAULT_INPUT =
  process.platform === "darwin" ? `rec -q ${RAW} -` : `arecord -q -t raw -f S16_LE -c 1 -r ${RATE}`;
export const DEFAULT_OUTPUT =
  process.platform === "darwin" ? `play -q ${RAW} -` : `aplay -q -t raw -f S16_LE -c 1 -r ${RATE}`;

const USAGE = `Usage: nestor-satellite run --core <url> --room <room> [options]

Run this machine's microphone and speaker, or its terminal, as a Nestor satellite.

Options:
  --core <url>          the core's voice server, e.g. http://nestor.local:8471
                        (required unless a pairing URI gives it)
  --room <slug>         the room the satellite is in: salon, cuisine… (required)
  --pairing-uri <uri>   pair with this pairing URI, made in Nestor when adding a satellite:
                        nestor+http://host:port/?code=K7QF2M9X (default: $${PAIRING_URI_ENV})
  --pairing-code <code> pair with this enrollment code, K7QF-2M9X (default: $${PAIRING_CODE_ENV})
                        without either, the satellite says and logs a device code to type in Nestor
  --id <slug>           this device's id (default: the host name)
  --model <text>        this device's model (default: node-satellite)
  --brand <slug>        its maker, optional
  --token-file <path>   where the token is kept (default: ~/.config/nestor-satellite/<id>.json)
  --input <command>     recorder printing raw 48 kHz s16le mono PCM, or "none" for silence
                        (default: ${DEFAULT_INPUT})
  --output <command>    player reading raw 48 kHz s16le mono PCM, or "none" to drop the audio
                        (default: ${DEFAULT_OUTPUT})
  --wake-word <text>    the word it wakes on until Nestor gives the household's; needs the
                        sherpa-onnx package next to this one (with it, Nestor's word wakes it
                        even without this option)
  --wake-variants <a,b> other spellings of that word that wake it too, comma-separated (at most
                        ${MAX_WAKE_VARIANTS})
  --wake-sensitivity <0..1> how easily that word wakes it: higher, fewer misses but more false
                        wakes (default: ${DEFAULT_WAKE_SENSITIVITY})
  --keywords-model <dir> a sherpa-onnx keyword spotting model's folder (default: an English model,
                        downloaded once into ~/.cache/nestor-satellite)
  --enter-to-talk       an empty line wakes it (its microphone goes to Nestor), another cuts it off
  --no-heard-cue        no soft cue when Nestor heard a request and works on it (the sounds of an
                        action done and of a failure still play)
  --text                talk in writing too: each line typed is sent, the answers are printed
  --no-voice            no microphone nor speaker (with --text: a terminal satellite)
  --locale <tag>        the language it speaks to people in: en, fr (default: $LC_ALL, $LANG…)
  -v, --verbose         say what happens
  --version             print the SDK version
  -h, --help            show this help`;

export interface Arguments {
  readonly core: string;
  readonly room: string;
  readonly id: string;
  readonly model: string;
  readonly brand: string | undefined;
  readonly tokenFile: string;
  readonly input: string;
  readonly output: string;
  readonly text: boolean;
  readonly voice: boolean;
  readonly enterToTalk: boolean;
  /** The meanings of an acknowledgement the speaker plays a sound for: all, or without `heard` (`--no-heard-cue`). */
  readonly cues: readonly Meaning[];
  /** The word listened for until the core gives the household's, its variants and sensitivity. */
  readonly wake:
    | { readonly word: string; readonly variants: readonly string[]; readonly sensitivity: number }
    | undefined;
  readonly keywordsModel: string | undefined;
  /** The enrollment code a person configured (canonical form), if any. */
  readonly enrollment: string | undefined;
  readonly locale: readonly string[];
  readonly verbose: boolean;
}

export function defaultId(): string {
  const slug = (hostname().toLowerCase().split(".")[0] ?? "").replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|-+$/g, "");
  return (slug || "satellite").slice(0, 64);
}

/** The arguments of `run`, then the environment; throws a usage error when they are wrong. */
export function parse(argv: readonly string[], env: Environment = process.env): Arguments | "help" | "version" {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    allowNegative: true,
    options: {
      core: { type: "string" },
      room: { type: "string" },
      id: { type: "string" },
      model: { type: "string" },
      brand: { type: "string" },
      "token-file": { type: "string" },
      input: { type: "string" },
      output: { type: "string" },
      text: { type: "boolean" },
      voice: { type: "boolean" },
      "enter-to-talk": { type: "boolean" },
      "heard-cue": { type: "boolean" },
      "wake-word": { type: "string" },
      "wake-variants": { type: "string" },
      "wake-sensitivity": { type: "string" },
      "keywords-model": { type: "string" },
      "pairing-uri": { type: "string" },
      "pairing-code": { type: "string" },
      locale: { type: "string" },
      verbose: { type: "boolean", short: "v" },
      version: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (values.version) return "version";
  if (positionals.length !== 1 || positionals[0] !== "run") throw new UsageError("expected the `run` command");
  const flags = values["pairing-uri"] !== undefined || values["pairing-code"] !== undefined;
  let provisioning: ReturnType<typeof readProvisioning>;
  try {
    provisioning = flags
      ? readProvisioning(values["pairing-uri"], values["pairing-code"])
      : readProvisioning(env[PAIRING_URI_ENV], env[PAIRING_CODE_ENV]);
  } catch (error) {
    throw new UsageError(error instanceof ProtocolError ? error.message : String(error));
  }
  const core = values.core ?? provisioning?.core ?? undefined;
  if (values.room === undefined) throw new UsageError("--room is required");
  if (core === undefined) throw new UsageError("--core is required, unless a pairing URI gives the core's address");
  const id = values.id ?? defaultId();
  const voice = values.voice ?? true;
  const enterToTalk = values["enter-to-talk"] ?? false;
  if (enterToTalk && !voice) throw new UsageError("--enter-to-talk wakes the microphone: it needs the voice");
  const heardCue = values["heard-cue"] ?? true;
  if (!heardCue && (!voice || values.output === "none")) {
    throw new UsageError("--no-heard-cue silences a sound of the speaker: it needs the voice and an output");
  }
  const keywordsModel = values["keywords-model"];
  if (!voice && (values["wake-word"] !== undefined || keywordsModel !== undefined)) {
    throw new UsageError("a wake word listens to the microphone: it needs the voice");
  }
  const wake = wakeOptions(values["wake-word"], values["wake-variants"], values["wake-sensitivity"]);
  return {
    core,
    room: values.room,
    id,
    model: values.model ?? "node-satellite",
    brand: values.brand,
    tokenFile: values["token-file"] ?? `~/.config/nestor-satellite/${id}.json`,
    input: values.input ?? DEFAULT_INPUT,
    output: values.output ?? DEFAULT_OUTPUT,
    text: values.text ?? false,
    voice,
    enterToTalk,
    cues: heardCue ? MEANINGS : MEANINGS.filter((meaning) => meaning !== "heard"),
    wake,
    keywordsModel,
    enrollment: provisioning?.enrollment,
    locale: values.locale === undefined ? languagesFromEnv(env) : [values.locale],
    verbose: values.verbose ?? false,
  };
}

export class UsageError extends Error {}

/** `--wake-word`, `--wake-variants` and `--wake-sensitivity`, checked as the protocol checks the household's. */
function wakeOptions(word: string | undefined, variants: string | undefined, sensitivity: string | undefined) {
  if (word === undefined) {
    if (variants !== undefined || sensitivity !== undefined) {
      throw new UsageError("--wake-variants and --wake-sensitivity go with --wake-word");
    }
    return undefined;
  }
  const length = (text: string) => [...text].length;
  const trimmed = word.trim();
  if (length(trimmed) === 0 || length(trimmed) > MAX_WAKE_WORD) {
    throw new UsageError(`--wake-word holds 1 to ${MAX_WAKE_WORD} characters`);
  }
  const others = [...new Set((variants ?? "").split(",").map((variant) => variant.trim()))].filter(Boolean);
  if (others.length > MAX_WAKE_VARIANTS || others.some((variant) => length(variant) > MAX_WAKE_WORD)) {
    throw new UsageError(
      `--wake-variants holds at most ${MAX_WAKE_VARIANTS} spellings of 1 to ${MAX_WAKE_WORD} characters`,
    );
  }
  const level = sensitivity === undefined ? DEFAULT_WAKE_SENSITIVITY : Number(sensitivity);
  if (sensitivity?.trim() === "" || !(level >= 0 && level <= 1)) {
    throw new UsageError("--wake-sensitivity is a number from 0 to 1");
  }
  return { word: trimmed, variants: others, sensitivity: level };
}

/** The wake word engine and the voice activity it needs, both by sherpa-onnx. */
export interface Listening {
  readonly word: KeywordWakeWord;
  readonly vad: VoiceActivity;
}

/**
 * The wake word engine and its voice activity, when `sherpa-onnx` is installed and the voice has a microphone; a
 * `UsageError` when `--wake-word` or `--keywords-model` asks for one without it.
 */
export async function wakeWordEngine(args: Arguments, logger: Logger): Promise<Listening | undefined> {
  if (!args.voice || args.input === "none") return undefined;
  const asked = args.wake !== undefined || args.keywordsModel !== undefined;
  try {
    const sherpa = await loadSherpa();
    const messages = new Messages(args.locale);
    const vad = await sileroVad({ sherpa: async () => sherpa as never, logger, messages });
    const word = keywordWakeWord({
      sherpa: async () => sherpa,
      logger,
      messages,
      ...(args.keywordsModel === undefined ? {} : { folder: args.keywordsModel }),
    });
    return { word, vad };
  } catch (error) {
    if (asked) throw new UsageError(describe(error));
    return undefined;
  }
}

/** The satellite; with `--text`, `show` prints the assistant's words. */
export function build(
  args: Arguments,
  logger: Logger,
  show: (text: string) => void = console.log,
  listening?: Listening,
): Satellite {
  const manifest = new Manifest({ id: args.id, model: args.model, room: args.room, brand: args.brand });
  let waking = "asleep";
  const satellite: Satellite = new Satellite({
    core: args.core,
    manifest,
    tokens: new FileTokenStore(args.tokenFile),
    ...(args.voice ? { voice: voice(args, logger) } : {}),
    ...(listening === undefined ? {} : { wakeWord: listening.word, vad: listening.vad }),
    ...(listening === undefined || args.wake === undefined ? {} : { listenFor: args.wake }),
    ...(args.text ? { text: { input: true, display: (text: string) => show(text) } } : {}),
    cues: args.cues,
    // The device code is said on the speaker with the bundled voice (unless --output none or
    // --no-voice) and logged; the terminal is not a screen a person looks at while pairing. No
    // camera either, so no enrollment.qr.
    pairing: { enrollment: args.enrollment },
    locale: args.locale,
    logger,
    body: {
      engaged: (uses) => {
        const state = uses.has("voice") ? "awake" : "asleep";
        if (state !== waking) logger.warn(satellite.messages.format("waking", { state }));
        waking = state;
      },
    },
  });
  return satellite;
}

/** The microphone and speaker: commands that record and play raw PCM, or silence. */
function voice(args: Arguments, logger: Logger): Voice {
  const source: AudioSource = args.input === "none" ? new SilenceSource(RATE) : new CommandSource(args.input);
  const sink: AudioSink = args.output === "none" ? new DiscardSink(RATE) : new CommandSink(args.output);
  return nodeVoice({ source, sink, logger });
}

/**
 * The lines typed in the terminal, until `signal` aborts: with `typing`, each is sent as typed text;
 * with `talking`, an empty line (any line without `typing`) wakes the satellite, or cuts it off when awake.
 */
function terminal(satellite: Satellite, logger: Logger, signal: AbortSignal, typing: boolean, talking: boolean): void {
  const lines = createInterface({ input: process.stdin, terminal: false });
  signal.addEventListener("abort", () => lines.close(), { once: true });
  lines.on("line", (line) => {
    const text = line.trim();
    if (!typing || text === "") {
      if (talking && !satellite.cancel()) satellite.wake(); // refused: the satellite says why
      return;
    }
    try {
      if (!satellite.sendText(text)) logger.warn(satellite.messages.format("text-not-sent"));
    } catch (error) {
      if (!(error instanceof CapabilityNotAllowed || error instanceof ProtocolError)) throw error;
      logger.warn(error.message);
    }
  });
}

function consoleLogger(verbose: boolean): Logger {
  const say = (message: string) => console.error(`[nestor-satellite] ${message}`);
  return { debug: verbose ? say : () => {}, info: verbose ? say : () => {}, warn: say };
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: ReturnType<typeof parse>;
  try {
    args = parse(argv);
  } catch (error) {
    console.error(`${describe(error)}\n\n${USAGE}`);
    return 2;
  }
  if (args === "help") {
    console.log(USAGE);
    return 0;
  }
  if (args === "version") {
    console.log(SDK_VERSION);
    return 0;
  }
  const logger = consoleLogger(args.verbose);
  let satellite: Satellite;
  let listening: Listening | undefined;
  try {
    listening = await wakeWordEngine(args, logger);
    satellite = build(args, logger, console.log, listening);
  } catch (error) {
    console.error(describe(error));
    return 2;
  }
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (args.text || args.enterToTalk) terminal(satellite, logger, stopping.signal, args.text, args.enterToTalk);
  if (args.voice && args.input !== "none" && !args.enterToTalk && listening === undefined) {
    logger.warn(satellite.messages.format("no-trigger"));
  }
  try {
    await satellite.run(stopping.signal);
    return 0;
  } catch (error) {
    console.error(describe(error));
    return 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    stopping.abort();
    listening?.word.close();
  }
}
