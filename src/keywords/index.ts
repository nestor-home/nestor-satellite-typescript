/**
 * `@nestor-home/satellite/keywords`, in Node: the household's word spotted on the device by sherpa-onnx
 * (https://github.com/k2-fsa/sherpa-onnx, Apache-2.0) in its WebAssembly build for Node, the `sherpa-onnx` npm
 * package (an optional peer dependency, about 16 MB, no native build), loaded on the first word.
 *
 *     const satellite = new Satellite({ voice, wakeWord: keywordWakeWord(), listenFor: { word: "Nestor" }, … });
 *
 * This is keyword spotting, not transcription: the word and each of its variants are spelled in the model's pieces
 * (`tokens.txt`: accents dropped, upper case, longest piece first), and the transducer's decoder searches the sound
 * for those sequences only, each with a boosting score and a trigger threshold. So any word the model can spell works
 * at once, with no training, and nothing else is ever recognised. The sensitivity sets both (`keywordTuning`, the
 * same formula in every Nestor SDK). The model is a keyword spotting folder (an encoder, a
 * decoder and a joiner in ONNX, and `tokens.txt`); by default the English GigaSpeech one
 * (`sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01`, Apache-2.0, 17.6 MB), downloaded once from
 * sherpa-onnx's releases, its SHA-256 checked, and kept in the cache folder. A dedicated model trained for the
 * word is not loaded here: the satellite reports it and listens by keywords.
 *
 * The word needs a voice activity too: `sileroVad()`, by the same package (`./vad.ts`).
 *
 * sherpa-onnx has no build on npm for browsers: a browser satellite plugs its own `WakeWord` and `VoiceActivity`, or
 * has none.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Messages } from "../i18n.js";
import { describe, type Logger, quietLogger } from "../log.js";
import { type Detection, KEYWORDS_DELAY_MS, type WakeWord, type WakeWordRequest, wakeSpanMs } from "../wake.js";

export { DEFAULT_VAD_MODEL, type SherpaVad, type SileroDetector, type SileroVadOptions, sileroVad } from "./vad.js";

/** The model used when none is given: English, from sherpa-onnx's releases. */
export const DEFAULT_KEYWORDS_MODEL = {
  name: "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01",
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2",
  sha256: "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a",
  size: 17_626_723,
} as const;

/**
 * The sherpa-onnx settings of a keyword for a sensitivity from 0 to 1, the same in every Nestor SDK:
 *
 *     boost     = 0.5 + sensitivity          (0.5 to 1.5)
 *     threshold = 0.45 - 0.4 * sensitivity  (0.45 to 0.05)
 *
 * `boost` is the boosting score each piece of the keyword gets in the decoder's search (higher: found more easily),
 * `threshold` how sure the model must be of each piece (lower: triggers more easily). At 0.5 both are sherpa-onnx's
 * defaults (1.0 and 0.25). They are written with three decimals on each keyword's line.
 */
export function keywordTuning(sensitivity: number): { readonly boost: number; readonly threshold: number } {
  if (!Number.isFinite(sensitivity) || sensitivity < 0 || sensitivity > 1) {
    throw new RangeError(`a sensitivity is between 0 and 1, not ${sensitivity}`);
  }
  return { boost: 0.5 + sensitivity, threshold: 0.45 - 0.4 * sensitivity };
}

/** How the model marks the start of a word. */
const WORD_START = "▁";
const SHERPA = "sherpa-onnx";

/** The part of the `sherpa-onnx` package this engine uses. */
export interface SherpaOnnx {
  createKws(config: object): KeywordSpotter;
}

export interface KeywordSpotter {
  createStream(): KeywordStream;
  isReady(stream: KeywordStream): boolean;
  decode(stream: KeywordStream): void;
  reset(stream: KeywordStream): void;
  getResult(stream: KeywordStream): { readonly keyword: string };
  free(): void;
}

export interface KeywordStream {
  acceptWaveform(sampleRate: number, samples: Float32Array): void;
  free(): void;
}

export interface KeywordWakeWordOptions {
  /** A keyword spotting model's folder; by default `DEFAULT_KEYWORDS_MODEL`, downloaded into `cache`. */
  readonly folder?: string;
  /** Where the default model is kept: `$XDG_CACHE_HOME/nestor-satellite` (`~/.cache/nestor-satellite`) by default. */
  readonly cache?: string;
  /** The `sherpa-onnx` package (default: `import("sherpa-onnx")`). */
  readonly sherpa?: () => Promise<SherpaOnnx>;
  readonly fetch?: typeof fetch;
  readonly logger?: Logger;
  /** What its log says, for people (default: the platform's languages). */
  readonly messages?: Messages;
}

/** The household's word spotted by sherpa-onnx: `new Satellite({ wakeWord: keywordWakeWord(), … })`. */
export function keywordWakeWord(options: KeywordWakeWordOptions = {}): KeywordWakeWord {
  return new KeywordWakeWord(options);
}

export async function loadSherpa(): Promise<SherpaOnnx> {
  try {
    const loaded = (await import(SHERPA)) as { default?: SherpaOnnx } & Partial<SherpaOnnx>;
    return (loaded.default ?? loaded) as SherpaOnnx;
  } catch (error) {
    throw new Error(
      `a wake word needs the optional peer dependency ${SHERPA} (\`pnpm add ${SHERPA}\`): ${describe(error)}`,
    );
  }
}

/**
 * sherpa-onnx tells no probability, only that every piece of the word cleared its threshold: that threshold is the
 * score sent with the wake, a lower bound.
 */
export class KeywordWakeWord implements WakeWord {
  /** sherpa-onnx spots a word about 0.4 s after its end ("Hey Jarvis": 0.42 s): `wakeSpanMs` with `KEYWORDS_DELAY_MS`. */
  spanMs = 0;
  private readonly logger: Logger;
  private readonly messages: Messages;
  private sherpa: Promise<SherpaOnnx> | null = null;
  private folder: Promise<string> | null = null;
  private spotter: { word: string; score: number; kws: KeywordSpotter; stream: KeywordStream } | null = null;
  /** The frame in floats, kept from one frame to the next. */
  private samples = new Float32Array(0);

  constructor(private readonly options: KeywordWakeWordOptions = {}) {
    this.logger = options.logger ?? quietLogger;
    this.messages = options.messages ?? new Messages();
  }

  /** Spot `request.word` and its variants from now on; rejects when the word cannot be spelled, and keeps its word. */
  async listen(request: WakeWordRequest): Promise<"keywords"> {
    const { word, variants, sensitivity } = request;
    const { boost, threshold } = keywordTuning(sensitivity);
    this.sherpa ??= (this.options.sherpa ?? loadSherpa)();
    this.folder ??= this.options.folder === undefined ? this.download() : Promise.resolve(this.options.folder);
    const [sherpa, folder] = await Promise.all([this.sherpa, this.folder]).catch((error: unknown) => {
      this.sherpa = this.folder = null; // tried again with the next word
      throw error;
    });
    const tokens = join(folder, "tokens.txt");
    const known = vocabulary(await readFile(tokens, "utf8"));
    const spellings = new Set([spell(word, known)]);
    for (const variant of variants) {
      try {
        spellings.add(spell(variant, known));
      } catch (error) {
        this.logger.warn(this.messages.format("wake-word-variant-dropped", { variant, error: describe(error) }));
      }
    }
    const label = `@${word.trim().replace(/\s+/g, "_")}`;
    const tuning = `:${boost.toFixed(3)} #${threshold.toFixed(3)} ${label}`;
    const keyword = [...spellings].map((pieces) => `${pieces} ${tuning}`).join("\n");
    const files = await readdir(folder);
    const kws = sherpa.createKws({
      featConfig: { sampleRate: 16_000, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: join(folder, part(files, "encoder")),
          decoder: join(folder, part(files, "decoder")),
          joiner: join(folder, part(files, "joiner")),
        },
        tokens,
        numThreads: 1,
        debug: 0,
      },
      keywords: "",
      keywordsScore: boost,
      keywordsThreshold: threshold,
      keywordsBuf: keyword,
      keywordsBufSize: Buffer.byteLength(keyword),
    });
    this.close();
    // The score of a wake is the keyword's threshold as sherpa-onnx was given it (three decimals); the label, which
    // takes no space, is never read back: a wake reports the household's word as given.
    this.spotter = { word, score: Number(threshold.toFixed(3)), kws, stream: kws.createStream() };
    this.spanMs = wakeSpanMs(request, KEYWORDS_DELAY_MS);
    return "keywords";
  }

  hear(pcm: Int16Array, sampleRate: number): Detection | null {
    const spotter = this.spotter;
    if (spotter === null) return null;
    if (this.samples.length !== pcm.length) this.samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) this.samples[i] = (pcm[i] as number) / 32_768;
    spotter.stream.acceptWaveform(sampleRate, this.samples);
    let found: Detection | null = null;
    while (spotter.kws.isReady(spotter.stream)) {
      spotter.kws.decode(spotter.stream);
      if (spotter.kws.getResult(spotter.stream).keyword !== "") {
        spotter.kws.reset(spotter.stream);
        found = { word: spotter.word, score: spotter.score };
      }
    }
    return found;
  }

  reset(): void {
    const spotter = this.spotter;
    if (spotter === null) return;
    spotter.stream.free();
    spotter.stream = spotter.kws.createStream();
  }

  /** Free the model; a later `listen` loads it again. */
  close(): void {
    this.spotter?.stream.free();
    this.spotter?.kws.free();
    this.spotter = null;
  }

  /** The default model's folder in the cache, downloaded and its SHA-256 checked the first time. */
  private async download(): Promise<string> {
    const { name, url, sha256, size } = DEFAULT_KEYWORDS_MODEL;
    const cache =
      this.options.cache ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "nestor-satellite");
    const folder = join(cache, name);
    if (existsSync(join(folder, "tokens.txt"))) return folder;
    this.logger.info(this.messages.format("model-downloading", { name, megabytes: Math.round(size / 1e6) }));
    const response = await (this.options.fetch ?? fetch)(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    const archive = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(archive).digest("hex");
    if (digest !== sha256) throw new Error(`${url}: SHA-256 ${digest}, not ${sha256}`);
    await mkdir(cache, { recursive: true });
    const work = await mkdtemp(join(cache, `${name}.`));
    try {
      await writeFile(join(work, "model.tar.bz2"), archive);
      await promisify(execFile)("tar", ["-xjf", "model.tar.bz2"], { cwd: work });
      await rm(folder, { recursive: true, force: true });
      await rename(join(work, name), folder);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    return folder;
  }
}

/** The pieces of a model's `tokens.txt`: one piece and its id a line. */
function vocabulary(tokens: string): ReadonlySet<string> {
  return new Set(tokens.split("\n").map((line) => line.split(/\s+/)[0] ?? ""));
}

/**
 * `word` in the model's pieces: accents dropped (NFD, combining marks removed), upper case, each word (between spaces
 * and punctuation other than an apostrophe: "Jean-Luc" is two) marked as one and cut longest piece first: "Hey
 * Jarvis" is `▁HE Y ▁JA R VI S` for the GigaSpeech model.
 */
function spell(word: string, known: ReadonlySet<string>): string {
  const plain = word
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}']/gu, " ")
    .toUpperCase();
  const pieces: string[] = [];
  for (const part of plain.split(" ").filter(Boolean)) {
    let rest = `${WORD_START}${part}`;
    while (rest.length > 0) {
      let end = rest.length;
      while (end > 0 && !known.has(rest.slice(0, end))) end--;
      if (end === 0) throw new Error(`the keyword spotting model cannot spell "${word}"`);
      pieces.push(rest.slice(0, end));
      rest = rest.slice(end);
    }
  }
  if (pieces.length === 0) throw new Error(`the keyword spotting model cannot spell "${word}"`);
  return pieces.join(" ");
}

/** The model file of `name` (encoder, decoder, joiner) in a folder's `files`: its int8 version when there is one. */
function part(files: readonly string[], name: string): string {
  const found = files.filter((file) => file.startsWith(name) && file.endsWith(".onnx"));
  found.sort((a, b) => Number(!a.endsWith(".int8.onnx")) - Number(!b.endsWith(".int8.onnx")) || a.localeCompare(b));
  const first = found[0];
  if (first === undefined) throw new Error(`no ${name} in the keyword spotting model's folder`);
  return first;
}
