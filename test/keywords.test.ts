/**
 * The keyword spotter of `@nestor-home/satellite/keywords`, with the real sherpa-onnx and its default model
 * (downloaded once into the user's cache, as a satellite does), on the model's own recordings.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Messages } from "../src/i18n.js";
import { DEFAULT_KEYWORDS_MODEL, keywordTuning, keywordWakeWord, sileroVad } from "../src/keywords/index.js";
import type { Detection } from "../src/wake.js";

const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "nestor-satellite");

/** A 16-bit mono WAV recording of the model's, as 20 ms frames. */
async function frames(name: string): Promise<{ rate: number; frames: Int16Array[] }> {
  const wav = await readFile(join(CACHE, DEFAULT_KEYWORDS_MODEL.name, "test_wavs", name));
  const rate = wav.readUInt32LE(24);
  const data = wav.indexOf("data") + 8;
  const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + data, wav.byteOffset + wav.length));
  const size = rate / 50;
  const out: Int16Array[] = [];
  for (let at = 0; at + size <= pcm.length; at += size) out.push(pcm.subarray(at, at + size));
  return { rate, frames: out };
}

function heard(word: ReturnType<typeof keywordWakeWord>, recording: { rate: number; frames: Int16Array[] }) {
  const found: Detection[] = [];
  for (const frame of recording.frames) {
    const detection = word.hear(frame, recording.rate);
    if (detection !== null) found.push(detection);
  }
  return found;
}

it("spots the word or any of its variants the model can spell, accents dropped, once; nothing elsewhere", async () => {
  const word = keywordWakeWord();
  const request = { word: "Nestor", variants: ["Lövely Chîld", "日本"], sensitivity: 0.6 };
  try {
    // "... had given her a lovely child whose place was ...": a variant, reported as the household's word.
    expect(await word.listen(request)).toBe("keywords");
    expect(heard(word, await frames("1.wav"))).toEqual([{ word: "Nestor", score: 0.21 }]); // its threshold, to 3 decimals
    expect(heard(word, await frames("0.wav"))).toEqual([]); // "after early nightfall the yellow lamps ..."
    await expect(word.listen({ ...request, word: "日本" })).rejects.toThrow(/cannot spell/); // and it keeps its word
    expect(heard(word, await frames("1.wav"))).toHaveLength(1);
  } finally {
    word.close();
  }
}, 60_000);

it("maps the sensitivity to sherpa-onnx's boost and threshold by the formula every Nestor SDK shares", () => {
  expect([0, 0.25, 0.5, 0.75, 1].map((s) => keywordTuning(s))).toEqual([
    { boost: 0.5, threshold: 0.45 },
    { boost: 0.75, threshold: 0.35 },
    { boost: 1, threshold: 0.25 }, // sherpa-onnx's own defaults
    { boost: 1.25, threshold: expect.closeTo(0.15, 10) },
    { boost: 1.5, threshold: expect.closeTo(0.05, 10) },
  ]);
  expect(() => keywordTuning(1.1)).toThrow(RangeError);
});

it("hands sherpa-onnx one line per spelling, each with its boost, threshold and the household's word; sends the longest whole", async () => {
  const folder = await mkdtemp(join(tmpdir(), "nestor-kws-"));
  const pieces = ["▁RI", "CH", "IE", "▁RI", "T", "I", "▁NE", "S", "TOR", "▁"];
  await writeFile(join(folder, "tokens.txt"), pieces.map((piece, id) => `${piece} ${id}`).join("\n"));
  for (const part of ["encoder", "decoder", "joiner"]) await writeFile(join(folder, `${part}.onnx`), "");
  const configs: { keywordsBuf: string }[] = [];
  const stream = { acceptWaveform() {}, free() {} };
  const kws = {
    createStream: () => stream,
    isReady: () => false,
    decode() {},
    reset() {},
    getResult: () => ({ keyword: "" }),
    free() {},
  };
  const sherpa = async () => ({
    createKws: (config: object) => {
      configs.push(config as { keywordsBuf: string });
      return kws;
    },
  });
  const warnings: string[] = [];
  const logger = { debug() {}, info() {}, warn: (line: string) => warnings.push(line) };
  const word = keywordWakeWord({ folder, sherpa, logger, messages: new Messages("fr") });
  // A variant spelled as the word itself is said once; punctuation but an apostrophe splits words ("Ri-Nestor" is
  // two); one the model cannot spell is left out.
  const variants = ["Ritchie", "Rïchie", "Ri-Nestor", "Ri4"];
  await word.listen({ word: "Richie", variants, sensitivity: 0.3 });
  expect(configs[0]?.keywordsBuf.split("\n")).toEqual([
    "▁RI CH IE :0.800 #0.330 @Richie",
    "▁RI T CH IE :0.800 #0.330 @Richie",
    "▁RI ▁NE S TOR :0.800 #0.330 @Richie",
  ]);
  expect(word.spanMs).toBe(500 + 130 * 8); // "Ri-Nestor": eight letters
  expect(warnings).toEqual([expect.stringMatching(/^« Ri4 » n'est pas écouté : le modèle de mots-clés ne sait pas/)]);
});

it("never keeps a model whose SHA-256 is not the one pinned, and tries again with the next word", async () => {
  const cache = await mkdtemp(join(tmpdir(), "nestor-kws-"));
  let fetches = 0;
  const fetch = async () => {
    fetches += 1;
    return new Response(new Uint8Array([1, 2, 3]));
  };
  const word = keywordWakeWord({ cache, fetch: fetch as typeof globalThis.fetch });
  const request = { word: "Nestor", variants: [], sensitivity: 0.5 };
  await expect(word.listen(request)).rejects.toThrow(/SHA-256/);
  await expect(word.listen(request)).rejects.toThrow(/SHA-256/);
  expect(fetches).toBe(2);
  expect(existsSync(cache) ? await readdir(cache) : []).toEqual([]);
});

it("tells speech from silence with Silero, at the microphone's rate", async () => {
  const vad = await sileroVad();
  const { frames: recorded } = await frames("0.wav");
  // At 48 kHz, as a microphone gives it: each sample three times.
  const at48 = [...recorded, ...Array.from({ length: 40 }, () => new Int16Array(320))].map((frame) =>
    Int16Array.from({ length: frame.length * 3 }, (_, i) => frame[Math.floor(i / 3)] as number),
  );
  const speech = at48.map((frame) => vad.speech(frame, 48_000));
  expect(speech.slice(0, 10)).toEqual(Array(10).fill(false)); // the recording opens on silence
  expect(speech.filter(Boolean).length).toBeGreaterThan(recorded.length / 2);
  expect(speech.at(-1)).toBe(false); // 0.8 s of silence after
});
