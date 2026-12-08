/**
 * The keyword spotter of `@nestor-home/satellite/keywords`, with the real sherpa-onnx and its default model
 * (downloaded once into the user's cache, as a satellite does), on the model's own recordings.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_KEYWORDS_MODEL, keywordWakeWord } from "../src/keywords/index.js";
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

it("spots any word the model can spell, accents dropped, once, in what is said; nothing elsewhere", async () => {
  const word = keywordWakeWord({ threshold: 0.2 });
  try {
    // "... had given her a lovely child whose place was ..."
    expect(await word.listen("Lövely Chîld")).toBe("keywords");
    expect(heard(word, await frames("1.wav"))).toEqual([{ word: "Lövely Chîld", score: 0.2 }]);
    expect(heard(word, await frames("0.wav"))).toEqual([]); // "after early nightfall the yellow lamps ..."
    await expect(word.listen("日本")).rejects.toThrow(/cannot spell/); // and it keeps its word
    expect(heard(word, await frames("1.wav"))).toHaveLength(1);
  } finally {
    word.close();
  }
}, 60_000);

it("never keeps a model whose SHA-256 is not the one pinned, and tries again with the next word", async () => {
  const cache = await mkdtemp(join(tmpdir(), "nestor-kws-"));
  let fetches = 0;
  const fetch = async () => {
    fetches += 1;
    return new Response(new Uint8Array([1, 2, 3]));
  };
  const word = keywordWakeWord({ cache, fetch: fetch as typeof globalThis.fetch });
  await expect(word.listen("Nestor")).rejects.toThrow(/SHA-256/);
  await expect(word.listen("Nestor")).rejects.toThrow(/SHA-256/);
  expect(fetches).toBe(2);
  expect(existsSync(cache) ? await readdir(cache) : []).toEqual([]);
});
