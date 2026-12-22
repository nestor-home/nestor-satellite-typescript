/**
 * Voice activity by Silero VAD (https://github.com/snakers4/silero-vad, MIT) in sherpa-onnx's WebAssembly build for
 * Node, the same optional `sherpa-onnx` package as the keyword spotter. The model (`silero_vad.onnx`, 0.6 MB) is
 * downloaded once from sherpa-onnx's releases, its SHA-256 checked, and kept in the cache folder.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Messages } from "../i18n.js";
import { type Logger, quietLogger } from "../log.js";
import type { VoiceActivity } from "../wake.js";
import { loadSherpa } from "./index.js";

/** The model used when none is given, from sherpa-onnx's releases. */
export const DEFAULT_VAD_MODEL = {
  name: "silero_vad.onnx",
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
  sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
  size: 643_854,
} as const;

/** The rate Silero reads, and how many samples at a time. */
const RATE = 16_000;
const WINDOW = 512;

/** The part of the `sherpa-onnx` package the voice activity uses. */
export interface SherpaVad {
  createVad(config: object): SileroDetector;
}

export interface SileroDetector {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  pop(): void;
  reset(): void;
}

export interface SileroVadOptions {
  /** A Silero VAD model file; by default `DEFAULT_VAD_MODEL`, downloaded into `cache`. */
  readonly model?: string;
  /** Where the default model is kept: `$XDG_CACHE_HOME/nestor-satellite` (`~/.cache/nestor-satellite`) by default. */
  readonly cache?: string;
  /** The `sherpa-onnx` package (default: `import("sherpa-onnx")`). */
  readonly sherpa?: () => Promise<SherpaVad>;
  readonly fetch?: typeof fetch;
  readonly logger?: Logger;
  /** What its log says, for people (default: the platform's languages). */
  readonly messages?: Messages;
}

/** Speech told from silence by Silero, ready once its model is: `new Satellite({ vad: await sileroVad(), … })`. */
export async function sileroVad(options: SileroVadOptions = {}): Promise<VoiceActivity> {
  const load = options.sherpa ?? (loadSherpa as unknown as () => Promise<SherpaVad>);
  const [sherpa, model] = await Promise.all([load(), options.model ?? download(options)]);
  const detector = sherpa.createVad({
    sileroVad: {
      model,
      threshold: 0.5,
      minSilenceDuration: 0.25,
      minSpeechDuration: 0.1,
      maxSpeechDuration: 20,
      windowSize: WINDOW,
    },
    sampleRate: RATE,
    numThreads: 1,
    provider: "cpu",
    debug: 0,
    bufferSizeInSeconds: 30,
  });
  return new SileroVad(detector);
}

class SileroVad implements VoiceActivity {
  /** What is left of the frames, at 16 kHz, until a whole window. */
  private pending = new Float32Array(0);
  private speaking = false;

  constructor(private readonly detector: SileroDetector) {}

  speech(pcm: Int16Array, sampleRate: number): boolean {
    const heard = resampled(pcm, sampleRate);
    const all = new Float32Array(this.pending.length + heard.length);
    all.set(this.pending);
    all.set(heard, this.pending.length);
    let start = 0;
    for (; start + WINDOW <= all.length; start += WINDOW) {
      this.detector.acceptWaveform(all.subarray(start, start + WINDOW));
      this.speaking = this.detector.isDetected();
      while (!this.detector.isEmpty()) this.detector.pop(); // the segments are not used: only whether one goes on
    }
    this.pending = all.slice(start);
    return this.speaking;
  }

  reset(): void {
    this.detector.reset();
    this.pending = new Float32Array(0);
    this.speaking = false;
  }
}

/** `pcm` at 16 kHz in floats, by linear interpolation. */
function resampled(pcm: Int16Array, sampleRate: number): Float32Array {
  const length = Math.round((pcm.length * RATE) / sampleRate);
  const out = new Float32Array(length);
  const step = sampleRate / RATE;
  for (let i = 0; i < length; i++) {
    const at = i * step;
    const before = Math.floor(at);
    const after = Math.min(before + 1, pcm.length - 1);
    const weight = at - before;
    out[i] = (((pcm[before] as number) * (1 - weight) + (pcm[after] as number) * weight) / 32_768) as number;
  }
  return out;
}

/** The default model in the cache, downloaded and its SHA-256 checked the first time. */
async function download(options: SileroVadOptions): Promise<string> {
  const { name, url, sha256, size } = DEFAULT_VAD_MODEL;
  const cache = options.cache ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "nestor-satellite");
  const file = join(cache, name);
  if (existsSync(file)) return file;
  const messages = options.messages ?? new Messages();
  (options.logger ?? quietLogger).info(
    messages.format("model-downloading", { name, megabytes: Math.max(1, Math.round(size / 1e6)) }),
  );
  const response = await (options.fetch ?? fetch)(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== sha256) throw new Error(`${url}: SHA-256 ${digest}, not ${sha256}`);
  await mkdir(cache, { recursive: true });
  const partial = `${file}.${process.pid}.part`;
  await writeFile(partial, bytes);
  await rename(partial, file);
  return file;
}
