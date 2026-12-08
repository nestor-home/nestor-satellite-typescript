/**
 * `@nestor-home/satellite/keywords`, in Node: the household's word spotted on the device by sherpa-onnx
 * (https://github.com/k2-fsa/sherpa-onnx, Apache-2.0) in its WebAssembly build for Node, the `sherpa-onnx` npm
 * package (an optional peer dependency, about 16 MB, no native build), loaded on the first word.
 *
 *     const satellite = new Satellite({ voice, wakeWord: keywordWakeWord(), word: "Nestor", … });
 *
 * Any word the model can spell works at once, with no training: it is spelled in the model's pieces
 * (`tokens.txt`), longest piece first, accents dropped. The model is a keyword spotting folder (an encoder, a
 * decoder and a joiner in ONNX, and `tokens.txt`); by default the English GigaSpeech one
 * (`sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01`, Apache-2.0, 17.6 MB), downloaded once from
 * sherpa-onnx's releases, its SHA-256 checked, and kept in the cache folder. A dedicated model trained for the
 * word is not loaded here: the satellite reports it and listens by keywords.
 *
 * sherpa-onnx has no build on npm for browsers: a browser satellite plugs its own `WakeWord`, or has none.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, type Logger, quietLogger } from "../log.js";
import type { Detection, WakeWord } from "../wake.js";

/** The model used when none is given: English, from sherpa-onnx's releases. */
export const DEFAULT_KEYWORDS_MODEL = {
  name: "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01",
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2",
  sha256: "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a",
  size: 17_626_723,
} as const;

/** sherpa-onnx's default: how sure each piece of the word must be, from 0 to 1. */
const THRESHOLD = 0.25;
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
  /** How sure each piece of the word must be, from 0 to 1 (0.25); also the score sent with a wake. */
  readonly threshold?: number;
  /** The `sherpa-onnx` package (default: `import("sherpa-onnx")`). */
  readonly sherpa?: () => Promise<SherpaOnnx>;
  readonly fetch?: typeof fetch;
  readonly logger?: Logger;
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
  /** sherpa-onnx spots a word about 0.3 s after its end (0.32 s for "hey jarvis", in the Rust SDK's measure). */
  readonly delayMs = 400;
  private readonly threshold: number;
  private readonly logger: Logger;
  private sherpa: Promise<SherpaOnnx> | null = null;
  private folder: Promise<string> | null = null;
  private spotter: { word: string; kws: KeywordSpotter; stream: KeywordStream } | null = null;
  /** The frame in floats, kept from one frame to the next. */
  private samples = new Float32Array(0);

  constructor(private readonly options: KeywordWakeWordOptions = {}) {
    this.threshold = options.threshold ?? THRESHOLD;
    this.logger = options.logger ?? quietLogger;
  }

  async listen(word: string): Promise<"keywords"> {
    this.sherpa ??= (this.options.sherpa ?? loadSherpa)();
    this.folder ??= this.options.folder === undefined ? this.download() : Promise.resolve(this.options.folder);
    const [sherpa, folder] = await Promise.all([this.sherpa, this.folder]).catch((error: unknown) => {
      this.sherpa = this.folder = null; // tried again with the next word
      throw error;
    });
    const tokens = join(folder, "tokens.txt");
    const keyword = `${spell(word, await readFile(tokens, "utf8"))} @${word.trim().replace(/\s+/g, "_")}`;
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
      keywordsThreshold: this.threshold,
      keywordsBuf: keyword,
      keywordsBufSize: Buffer.byteLength(keyword),
    });
    this.close();
    this.spotter = { word, kws, stream: kws.createStream() };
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
        found = { word: spotter.word, score: this.threshold };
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
    this.logger.info(`downloading the wake word model ${name} (${Math.round(size / 1e6)} MB)`);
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

/**
 * `word` in the model's pieces (`tokens.txt`: one piece and its id a line), each word marked as one, cut longest
 * piece first, accents dropped: "Hey Jarvis" is `▁HE Y ▁JA R VI S` for the GigaSpeech model.
 */
function spell(word: string, vocabulary: string): string {
  const known = new Set(vocabulary.split("\n").map((line) => line.split(/\s+/)[0]));
  const plain = word.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().trim();
  const pieces: string[] = [];
  for (const part of plain.split(/\s+/)) {
    let rest = `${WORD_START}${part}`;
    while (rest.length > 0) {
      let end = rest.length;
      while (end > 0 && !known.has(rest.slice(0, end))) end--;
      if (end === 0) throw new Error(`the keyword spotting model cannot spell "${word}"`);
      pieces.push(rest.slice(0, end));
      rest = rest.slice(end);
    }
  }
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
