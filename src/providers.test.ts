import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  detectVoiceGender,
  groupUtterances,
  readWaveDataOffset,
  translateTexts,
} from "./providers.js";

test("groups adjacent utterances only when speaker and timing fit", () => {
  const grouped = groupUtterances([
    { start: 0, end: 1.2, text: "Hello.", speaker: 0 },
    { start: 1.5, end: 2, text: "How are you?", speaker: 0 },
    { start: 2.2, end: 2.8, text: "I'm fine.", speaker: 1 },
    { start: 4, end: 4.5, text: "Goodbye.", speaker: 1 },
    { start: 5, end: 6, text: "   ", speaker: 1 },
  ]);

  assert.deepEqual(grouped.map(({ start, end, text, speaker }) => ({
    start,
    end,
    text,
    speaker,
  })), [
    { start: 0, end: 2, text: "Hello. How are you?", speaker: 0 },
    { start: 2.2, end: 2.8, text: "I'm fine.", speaker: 1 },
    { start: 4, end: 4.5, text: "Goodbye.", speaker: 1 },
  ]);
});

test("translates in request-sized batches and preserves text order", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[][] = [];
  globalThis.fetch = async (_input, init) => {
    const form = new URLSearchParams(init?.body as string);
    const batch = form.getAll("text");
    calls.push(batch);
    return new Response(JSON.stringify({
      translations: batch.map((text) => ({ text: `translated:${text}` })),
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const source = Array.from({ length: 41 }, (_, index) => `line-${index}`);
    const translated = await translateTexts(
      source,
      "UK",
      "test-key",
      "https://deepl.test/translate"
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.length, 40);
    assert.equal(calls[1]?.length, 1);
    assert.deepEqual(translated, source.map((text) => `translated:${text}`));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retries DeepL rate limiting without changing translation order", async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    if (attempts === 1) return new Response("rate limited", { status: 429 });
    return new Response(JSON.stringify({
      translations: [{ text: "translated" }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    assert.deepEqual(
      await translateTexts(["source"], "UK", "test-key", "https://deepl.test/translate"),
      ["translated"]
    );
    assert.equal(attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("estimates low and high speaker pitch from WAV audio", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "seslifilm-provider-test-"));
  const sampleRate = 16_000;
  const sampleCount = sampleRate;
  const data = Buffer.alloc(sampleCount * 2);
  const wave = Buffer.alloc(44 + data.length);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(36 + data.length, 4);
  wave.write("WAVE", 8);
  wave.write("fmt ", 12);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(data.length, 40);

  try {
    for (const [frequency, expected] of [[110, "male"], [220, "female"]] as const) {
      for (let index = 0; index < sampleCount; index++) {
        const time = index / sampleRate;
        const value = 0.7 * Math.sin(2 * Math.PI * frequency * time) +
          0.2 * Math.sin(4 * Math.PI * frequency * time);
        data.writeInt16LE(Math.round(value * 30_000), index * 2);
      }
      data.copy(wave, 44);
      const filePath = path.join(directory, `${frequency}.wav`);
      await writeFile(filePath, wave);
      const dataOffset = await readWaveDataOffset(filePath);
      assert.equal(await detectVoiceGender(filePath, dataOffset, 0, 1), expected);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
