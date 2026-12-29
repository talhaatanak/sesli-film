import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { request as httpsRequest } from "node:https";

export interface Utterance {
  start: number;
  end: number;
  text: string;
  speaker?: number;
}

export interface SpeechChunk extends Utterance {
  gender?: "female" | "male";
}

interface DeepgramResponse {
  results?: {
    utterances?: Array<{
      start?: number;
      end?: number;
      transcript?: string;
      speaker?: number;
    }>;
    channels?: Array<{
      alternatives?: Array<{ transcript?: string }>;
    }>;
  };
}

export function groupUtterances(utterances: Utterance[]): SpeechChunk[] {
  const grouped: SpeechChunk[] = [];

  for (const utterance of utterances) {
    const text = utterance.text.trim();
    if (!text || !Number.isFinite(utterance.start) || !Number.isFinite(utterance.end)) {
      continue;
    }

    const previous = grouped[grouped.length - 1];
    if (
      previous &&
      previous.speaker === utterance.speaker &&
      utterance.start - previous.end <= 0.8 &&
      utterance.start >= previous.end &&
      utterance.end - previous.start <= 12 &&
      previous.text.length + text.length <= 420
    ) {
      previous.text = `${previous.text} ${text}`;
      previous.end = utterance.end;
      continue;
    }

    grouped.push({
      ...utterance,
      text,
    });
  }

  return grouped;
}

async function postAudioToDeepgram(
  audioPath: string,
  apiKey: string
): Promise<DeepgramResponse> {
  const audioSize = (await stat(audioPath)).size;
  const endpoint = new URL("https://api.deepgram.com/v1/listen");
  endpoint.searchParams.set("model", "nova-3");
  endpoint.searchParams.set("smart_format", "true");
  endpoint.searchParams.set("utterances", "true");
  endpoint.searchParams.set("diarize_model", "latest");
  endpoint.searchParams.set("punctuate", "true");
  endpoint.searchParams.set("detect_language", "true");

  return new Promise((resolve, reject) => {
    const request = httpsRequest(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "audio/wav",
        "Content-Length": audioSize,
      },
      timeout: 600_000,
      maxHeaderSize: 16 * 1024,
    }, (response) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      response.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > 20 * 1024 * 1024) {
          response.destroy(new Error("Deepgram yanıtı boyut sınırını aştı."));
          return;
        }
        chunks.push(chunk);
      });
      response.once("error", reject);
      response.once("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
          reject(new Error(`Deepgram isteği başarısız oldu (${response.statusCode ?? "bilinmeyen durum"}): ${body.slice(0, 600)}`));
          return;
        }
        try {
          resolve(JSON.parse(body) as DeepgramResponse);
        } catch {
          reject(new Error("Deepgram geçerli bir JSON yanıtı döndürmedi."));
        }
      });
    });

    request.once("timeout", () => request.destroy(new Error("Deepgram isteği zaman aşımına uğradı.")));
    request.once("error", reject);
    const input = createReadStream(audioPath);
    input.once("error", (error) => request.destroy(error));
    input.pipe(request);
  });
}

export async function transcribeAudio(
  audioPath: string,
  apiKey: string
): Promise<Utterance[]> {
  const response = await postAudioToDeepgram(audioPath, apiKey);
  const sourceUtterances = response.results?.utterances ?? [];
  const utterances = sourceUtterances.flatMap((item) => {
    const text = item.transcript?.trim();
    if (
      !text ||
      typeof item.start !== "number" ||
      typeof item.end !== "number" ||
      item.end <= item.start
    ) {
      return [];
    }
    return [{
      start: item.start,
      end: item.end,
      text,
      speaker: item.speaker,
    }];
  });

  if (utterances.length > 0) return utterances;

  const transcript = response.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim();
  if (transcript) return [{ start: 0, end: 1, text: transcript }];
  throw new Error("Deepgram videoda çevrilebilir konuşma bulamadı.");
}

export async function translateTexts(
  texts: string[],
  targetLanguage: string,
  apiKey: string,
  apiUrl = "https://api-free.deepl.com/v2/translate"
): Promise<string[]> {
  const translations: string[] = [];
  const maxItemsPerRequest = 40;
  const maxRequestBytes = 100_000;

  for (let offset = 0; offset < texts.length;) {
    const batch: string[] = [];
    while (offset < texts.length && batch.length < maxItemsPerRequest) {
      const text = texts[offset]!;
      const candidate = [...batch, text];
      const encodedLength = new URLSearchParams([
        ["target_lang", targetLanguage],
        ...candidate.map((value) => ["text", value] as [string, string]),
      ]).toString().length;
      if (encodedLength > maxRequestBytes) {
        if (batch.length === 0) {
          throw new Error("DeepL'e gönderilecek bir metin tek isteğin sınırını aşıyor.");
        }
        break;
      }
      batch.push(text);
      offset++;
    }

    const body = new URLSearchParams({ target_lang: targetLanguage });
    for (const text of batch) body.append("text", text);
    let response: Response | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      response = await fetch(apiUrl, {
        method: "POST",
        headers: {
          Authorization: `DeepL-Auth-Key ${apiKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
        signal: AbortSignal.timeout(45_000),
      });
      if (
        response.ok ||
        (response.status !== 429 && response.status < 500) ||
        attempt === 2
      ) {
        break;
      }
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
    if (!response) throw new Error("DeepL yanıt vermedi.");
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 600);
      throw new Error(`DeepL isteği başarısız oldu (${response.status}): ${detail}`);
    }

    const result = await response.json() as {
      translations?: Array<{ text?: string }>;
    };
    const batchTranslations = result.translations?.map((item) => item.text);
    if (!batchTranslations || batchTranslations.length !== batch.length || batchTranslations.some((text) => !text)) {
      throw new Error("DeepL, gönderilen konuşmaların tamamı için çeviri döndürmedi.");
    }
    translations.push(...batchTranslations as string[]);
  }

  return translations;
}

export async function readWaveDataOffset(audioPath: string): Promise<number> {
  const handle = await open(audioPath, "r");
  try {
    const header = Buffer.alloc(12);
    await handle.read(header, 0, header.length, 0);
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("Ses dosyası beklenen WAV biçiminde değil.");
    }

    let offset = 12;
    const chunkHeader = Buffer.alloc(8);
    while (offset + 8 <= (await handle.stat()).size) {
      const { bytesRead } = await handle.read(chunkHeader, 0, 8, offset);
      if (bytesRead !== 8) break;
      const chunkSize = chunkHeader.readUInt32LE(4);
      if (chunkHeader.toString("ascii", 0, 4) === "data") return offset + 8;
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    throw new Error("WAV içinden ses verisi bulunamadı.");
  } finally {
    await handle.close();
  }
}

export async function detectVoiceGender(
  handlePath: string,
  dataOffset: number,
  startSeconds: number,
  endSeconds: number
): Promise<"female" | "male" | undefined> {
  const duration = Math.min(0.55, endSeconds - startSeconds);
  if (duration < 0.16) return undefined;
  const sourceSampleRate = 16_000;
  const start = Math.max(0, startSeconds + (endSeconds - startSeconds - duration) / 2);
  const byteCount = Math.floor(duration * sourceSampleRate) * 2;
  const sampleBytes = Buffer.alloc(byteCount);
  const handle = await open(handlePath, "r");
  let samples: Float64Array;
  try {
    const { bytesRead } = await handle.read(
      sampleBytes,
      0,
      byteCount,
      dataOffset + Math.floor(start * sourceSampleRate) * 2
    );
    if (bytesRead < 2_400) return undefined;
    samples = new Float64Array(Math.floor(bytesRead / 2));
    let mean = 0;
    for (let index = 0; index < samples.length; index++) {
      const value = sampleBytes.readInt16LE(index * 2) / 32768;
      samples[index] = value;
      mean += value;
    }
    mean /= samples.length;
    let energy = 0;
    for (let index = 0; index < samples.length; index++) {
      samples[index] = samples[index]! - mean;
      energy += samples[index]! * samples[index]!;
    }
    if (energy / samples.length < 0.00002) return undefined;
  } finally {
    await handle.close();
  }

  const pitchSampleRate = 8_000;
  const pitchSamples = new Float64Array(Math.floor(samples.length / 2));
  for (let index = 0; index < pitchSamples.length; index++) {
    pitchSamples[index] = (samples[index * 2]! + samples[index * 2 + 1]!) / 2;
  }
  const minLag = Math.floor(pitchSampleRate / 330);
  const maxLag = Math.floor(pitchSampleRate / 75);
  const windowSize = pitchSamples.length - maxLag;
  const correlations = new Float64Array(maxLag + 1);
  let bestCorrelation = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let cross = 0;
    let leftEnergy = 0;
    let rightEnergy = 0;
    for (let index = 0; index < windowSize; index++) {
      const left = pitchSamples[index]!;
      const right = pitchSamples[index + lag]!;
      cross += left * right;
      leftEnergy += left * left;
      rightEnergy += right * right;
    }
    const correlation = cross / Math.sqrt(leftEnergy * rightEnergy || 1);
    correlations[lag] = correlation;
    if (correlation > bestCorrelation) {
      bestCorrelation = correlation;
    }
  }

  if (bestCorrelation < 0.35) return undefined;
  let bestLag = 0;
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (
      correlations[lag]! >= bestCorrelation * 0.92 &&
      correlations[lag]! >= correlations[lag - 1]! &&
      correlations[lag]! >= correlations[lag + 1]!
    ) {
      bestLag = lag;
      break;
    }
  }
  if (bestLag === 0) return undefined;
  const fundamentalFrequency = pitchSampleRate / bestLag;
  return fundamentalFrequency >= 155 ? "female" : "male";
}
