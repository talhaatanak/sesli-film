import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { isPublicAddress, parseMediaUrl } from "./security.js";
import {
  detectVoiceGender,
  groupUtterances,
  readWaveDataOffset,
  synthesizeSpeech,
  transcribeAudio,
  translateTexts,
} from "./providers.js";

const app = express();
const ffmpegPath: string | null = createRequire(import.meta.url)("ffmpeg-static");
const port = Number(process.env.PORT) || 3000;
const publicDirectory = path.resolve(process.cwd(), "public");
const workDirectory = path.join(tmpdir(), "seslifilm");
const maxVideoBytes = 250 * 1024 * 1024;
const maxVideoSeconds = 60 * 60;
const languages = new Set(["tr", "en", "uk", "es", "fr", "de", "it", "pt", "ar", "ru", "ja", "ko", "zh", "hi", "nl"]);
const jobs = new Map<string, Job>();
const upload = multer({
  dest: path.join(workDirectory, "uploads"),
  limits: { fileSize: maxVideoBytes, files: 1, fields: 4 },
});

type JobStatus = "queued" | "downloading" | "translating" | "encoding" | "done" | "error";

interface Job {
  id: string;
  directory: string;
  status: JobStatus;
  progress: number;
  message: string;
  downloadPath?: string;
  updatedAt: number;
}

function setJob(job: Job, status: JobStatus, progress: number, message: string): void {
  job.status = status;
  job.progress = progress;
  job.message = message;
  job.updatedAt = Date.now();
}

function runProcess(command: string, args: string[], collectOutput = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";

    child.stderr.on("data", (chunk: Buffer) => {
      if (collectOutput && stderr.length < 1024 * 1024) stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(collectOutput ? stderr.slice(-1500) : `Media command exited with code ${code}.`));
    });
  });
}

async function probeVideo(filePath: string): Promise<{ duration: number; hasAudio: boolean }> {
  const output = await runProcess(ffmpegPath!, [
    "-hide_banner",
    "-i",
    filePath,
    "-t",
    "0.001",
    "-f",
    "null",
    "-",
  ], true);
  const match = output.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  if (!match) throw new Error("Bu dosya okunabilir bir video içermiyor.");

  const duration = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return { duration, hasAudio: /Stream #\d+:\d+.*Audio:/i.test(output) };
}

async function downloadMedia(url: URL, destination: string, redirects = 0): Promise<void> {
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  const address = addresses.find((item) => isPublicAddress(item.address));
  if (!address || addresses.some((item) => !isPublicAddress(item.address))) {
    throw new Error("Bağlantı güvenli bir herkese açık sunucuya yönelmiyor.");
  }

  await new Promise<void>((resolve, reject) => {
    let bytes = 0;
    const requestOptions: RequestOptions = {
      lookup: ((hostname: string, options: unknown, callback?: unknown) => {
        if (typeof options === "function") {
          (options as (error: NodeJS.ErrnoException | null, address: string, family: number) => void)(
            null,
            address.address,
            address.family
          );
          return;
        }
        const lookupOptions = options as { all?: boolean };
        const resolvedCallback = callback as (
          error: NodeJS.ErrnoException | null,
          address: string | Array<{ address: string; family: number }>,
          family?: number
        ) => void;
        if (lookupOptions.all) {
          resolvedCallback(null, [{ address: address.address, family: address.family }]);
        } else {
          resolvedCallback(null, address.address, address.family);
        }
      }) as RequestOptions["lookup"],
      timeout: 30_000,
      maxHeaderSize: 16 * 1024,
    };
    const request = httpsRequest(url, requestOptions, (response) => {
      if ([301, 302, 307, 308].includes(response.statusCode ?? 0)) {
        if (redirects >= 3) {
          response.resume();
          reject(new Error("Video bağlantısı üçten fazla yönlendirme yapıyor."));
          return;
        }
        const location = response.headers.location;
        response.resume();
        if (!location) {
          reject(new Error("Video yönlendirmesi geçerli bir hedef vermedi."));
          return;
        }
        let redirectUrl: URL;
        try {
          redirectUrl = new URL(location, url);
        } catch {
          reject(new Error("Video yönlendirmesi geçerli bir URL değil."));
          return;
        }
        if (redirectUrl.protocol !== "https:" || redirectUrl.username || redirectUrl.password) {
          reject(new Error("Video yönlendirmesi yalnızca kimliksiz HTTPS olmalıdır."));
          return;
        }
        void downloadMedia(redirectUrl, destination, redirects + 1).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error("Video bağlantısı bir dosya döndürmelidir."));
        return;
      }
      const contentLength = Number(response.headers["content-length"]);
      if (Number.isFinite(contentLength) && contentLength > maxVideoBytes) {
        response.destroy();
        reject(new Error("Video boyutu 250 MB sınırını aşıyor."));
        return;
      }
      const contentType = response.headers["content-type"]?.toLowerCase() ?? "";
      if (contentType && !contentType.startsWith("video/") && !contentType.includes("octet-stream")) {
        response.destroy();
        reject(new Error("Bağlantı bir video dosyasına ait görünmüyor."));
        return;
      }
      const output = createWriteStream(destination, { flags: "wx" });
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxVideoBytes) {
          request.destroy(new Error("Video boyutu 250 MB sınırını aşıyor."));
        }
      });
      response.on("error", (error) => output.destroy(error));
      output.once("error", reject);
      output.once("finish", () => {
        if (bytes === 0) reject(new Error("Bağlantı boş bir dosya döndürdü."));
        else resolve();
      });
      response.pipe(output);
    });

    request.once("timeout", () => request.destroy(new Error("Video sunucusu zaman aşımına uğradı.")));
    request.once("error", (error) => {
      reject(error);
    });
    request.end();
  });
}

const deeplLanguageCodes: Record<string, string> = {
  tr: "TR",
  en: "EN-US",
  uk: "UK",
  es: "ES",
  fr: "FR",
  de: "DE",
  it: "IT",
  pt: "PT-PT",
  ar: "AR",
  ru: "RU",
  ja: "JA",
  ko: "KO",
  zh: "ZH",
  hi: "HI",
  nl: "NL",
};

async function translateVideo(
  job: Job,
  inputPath: string,
  language: string,
  duration: number,
  hasAudio: boolean
): Promise<void> {
  if (!ffmpegPath) throw new Error("FFmpeg medya aracı bu sunucuda bulunamadı.");
  const deepgramKey = process.env.DEEPGRAM_API_KEY;
  const deeplKey = process.env.DEEPL_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!deepgramKey || !deeplKey || !openaiKey) {
    const missing = [
      !deepgramKey && "DEEPGRAM_API_KEY",
      !deeplKey && "DEEPL_API_KEY",
      !openaiKey && "OPENAI_API_KEY",
    ].filter(Boolean).join(", ");
    throw new Error(`Çeviri servisleri yapılandırılmamış: ${missing}.`);
  }

  const targetLanguage = deeplLanguageCodes[language];
  if (!targetLanguage) throw new Error("DeepL bu hedef dili desteklemiyor.");

  const audioPath = path.join(job.directory, "source-audio.wav");
  const chunkDirectory = path.join(job.directory, "speech-chunks");
  const outputPath = path.join(job.directory, "sesli-ceviri.mp4");
  await mkdir(chunkDirectory, { recursive: true });

  try {
    setJob(job, "encoding", 10, "Videonun konuşma sesi hazırlanıyor.");
    await runProcess(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-i", inputPath,
      "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
      "-f", "wav", audioPath,
    ]);

    setJob(job, "translating", 18, "Konuşmalar Deepgram ile yazıya dökülüyor.");
    const utterances = await transcribeAudio(audioPath, deepgramKey);
    if (utterances.length === 0) throw new Error("Videoda çevrilebilir konuşma bulunamadı.");

    const speechChunks = groupUtterances(utterances);
    const dataOffset = await readWaveDataOffset(audioPath);
    const speakerVotes = new Map<number, { female: number; male: number }>();
    for (const chunk of speechChunks) {
      chunk.gender = await detectVoiceGender(audioPath, dataOffset, chunk.start, chunk.end);
      if (chunk.speaker !== undefined && chunk.gender) {
        const votes = speakerVotes.get(chunk.speaker) ?? { female: 0, male: 0 };
        votes[chunk.gender]++;
        speakerVotes.set(chunk.speaker, votes);
      }
    }
    for (const chunk of speechChunks) {
      if (chunk.speaker === undefined) continue;
      const votes = speakerVotes.get(chunk.speaker);
      if (votes && votes.female + votes.male > 0) {
        chunk.gender = votes.female >= votes.male ? "female" : "male";
      }
    }

    setJob(job, "translating", 32, "Konuşmalar DeepL ile çevriliyor.");
    const translations = await translateTexts(
      speechChunks.map((chunk) => chunk.text),
      targetLanguage,
      deeplKey,
      process.env.DEEPL_API_URL || "https://api-free.deepl.com/v2/translate"
    );

    const clipPaths = speechChunks.map((_, index) =>
      path.join(chunkDirectory, `speech-${String(index).padStart(5, "0")}.wav`)
    );
    let completed = 0;
    let nextChunk = 0;
    const workerCount = Math.min(4, speechChunks.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextChunk++;
        if (index >= speechChunks.length) return;
        const chunk = speechChunks[index]!;
        const voice = chunk.gender === "female" ? "nova" : chunk.gender === "male" ? "onyx" : "alloy";
        await synthesizeSpeech(translations[index]!, voice, openaiKey, clipPaths[index]!);
        completed++;
        job.progress = Math.min(76, 42 + Math.round((completed / speechChunks.length) * 32));
        job.message = `Çevrilen konuşmalar seslendiriliyor (${completed}/${speechChunks.length}).`;
        job.updatedAt = Date.now();
      }
    }));

    setJob(job, "encoding", 80, "Çevrilen konuşmalar videoyla eşleştiriliyor.");
    const ffmpegArgs = ["-hide_banner", "-loglevel", "error", "-i", inputPath];
    let backgroundAudioIndex = 0;
    if (!hasAudio) {
      backgroundAudioIndex = 1;
      ffmpegArgs.push(
        "-f", "lavfi", "-t", String(duration), "-i",
        "anullsrc=channel_layout=mono:sample_rate=48000"
      );
    }
    for (const clipPath of clipPaths) ffmpegArgs.push("-i", clipPath);

    const filters = [
      `[${backgroundAudioIndex}:a:0]volume=0.12,aresample=48000,` +
      `aformat=channel_layouts=mono,apad,atrim=duration=${duration}[background]`,
    ];
    const mixInputs = ["[background]"];
    speechChunks.forEach((chunk, index) => {
      const inputIndex = (hasAudio ? 1 : 2) + index;
      const delay = Math.max(0, Math.round(chunk.start * 1000));
      const label = `voice${index}`;
      filters.push(`[${inputIndex}:a:0]aresample=48000,aformat=channel_layouts=mono,adelay=${delay}|${delay}[${label}]`);
      mixInputs.push(`[${label}]`);
    });
    filters.push(
      `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:` +
      "dropout_transition=0:normalize=0,alimiter=limit=0.95[dub]"
    );
    ffmpegArgs.push(
      "-filter_complex", filters.join(";"),
      "-map", "0:v:0", "-map", "[dub]",
      "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
      "-t", String(duration), "-movflags", "+faststart", outputPath
    );
    await runProcess(ffmpegPath, ffmpegArgs);
    job.downloadPath = outputPath;
    setJob(job, "done", 100, "Videonun sesli çevirisi hazır.");
  } finally {
    await rm(audioPath, { force: true });
    await rm(chunkDirectory, { recursive: true, force: true });
  }
}

async function runJob(job: Job, inputPath: string, language: string): Promise<void> {
  try {
    if (!ffmpegPath) throw new Error("FFmpeg medya aracı bu sunucuda bulunamadı.");
    setJob(job, "encoding", 8, "Video biçimi ve süresi kontrol ediliyor.");
    const { duration, hasAudio } = await probeVideo(inputPath);
    if (duration > maxVideoSeconds) throw new Error("Bu ilk sürümde video süresi en fazla 60 dakika olabilir.");
    if (duration <= 0) throw new Error("Videonun süresi okunamadı.");
    setJob(job, "translating", 15, "Sesli çeviri başlatılıyor.");
    await translateVideo(job, inputPath, language, duration, hasAudio);
  } catch (error) {
    setJob(job, "error", 0, error instanceof Error ? error.message : "Video işlenemedi.");
  } finally {
    await rm(inputPath, { force: true });
    if (job.status === "error") {
      await rm(job.directory, { recursive: true, force: true });
    }
  }
}

function requireConfigured(_request: Request, response: Response, next: NextFunction): void {
  const missing = [
    !process.env.DEEPGRAM_API_KEY && "DEEPGRAM_API_KEY",
    !process.env.DEEPL_API_KEY && "DEEPL_API_KEY",
    !process.env.OPENAI_API_KEY && "OPENAI_API_KEY",
  ].filter(Boolean);
  if (missing.length > 0) {
    response.status(503).json({
      error: `Sesli çeviri yapılandırması eksik: ${missing.join(", ")}.`,
    });
    return;
  }
  next();
}

app.get("/health", (_request, response) => response.json({ status: "ok" }));
app.get("/api/health", (_request, response) => response.json({
  deepgram: Boolean(process.env.DEEPGRAM_API_KEY),
  deepl: Boolean(process.env.DEEPL_API_KEY),
  speech: Boolean(process.env.OPENAI_API_KEY),
}));
app.use(express.static(publicDirectory, { extensions: ["html"] }));
app.use("/api", express.json({ limit: "10kb" }));
app.post("/api/jobs", requireConfigured, upload.single("video"), async (request, response) => {
  const language = typeof request.body.language === "string" ? request.body.language : "";
  const confirmed = request.body.rightsConfirmed === "true";
  const rawUrl = typeof request.body.url === "string" ? request.body.url.trim() : "";
  const uploadedPath = request.file?.path;

  if (!confirmed) {
    if (uploadedPath) await rm(uploadedPath, { force: true });
    response.status(400).json({ error: "İşleme hakkınız olduğunu onaylamalısınız." });
    return;
  }
  if (!languages.has(language)) {
    if (uploadedPath) await rm(uploadedPath, { force: true });
    response.status(400).json({ error: "Seçilen dil desteklenmiyor." });
    return;
  }
  if (jobs.size > 0 && [...jobs.values()].some((job) => ["queued", "downloading", "translating", "encoding"].includes(job.status))) {
    if (uploadedPath) await rm(uploadedPath, { force: true });
    response.status(429).json({ error: "Başka bir video şu anda işleniyor. İş bitince tekrar deneyin." });
    return;
  }
  if (!uploadedPath && !rawUrl) {
    response.status(400).json({ error: "Video dosyası veya doğrudan bağlantı gerekli." });
    return;
  }

  const mediaUrl = rawUrl ? parseMediaUrl(rawUrl) : null;
  if (rawUrl && !mediaUrl) {
    response.status(400).json({ error: "Yalnızca kimliksiz, doğrudan HTTPS video dosyaları kabul edilir. YouTube ve benzeri sayfa adresleri desteklenmez." });
    return;
  }

  const id = randomUUID();
  const directory = path.join(workDirectory, "jobs", id);
  const job: Job = {
    id,
    directory,
    status: mediaUrl ? "downloading" : "queued",
    progress: mediaUrl ? 3 : 5,
    message: mediaUrl ? "Güvenli video bağlantısı indiriliyor." : "Yüklenen video doğrulanıyor.",
    updatedAt: Date.now(),
  };
  jobs.set(id, job);
  response.status(202).json({ id });

  void (async () => {
    let inputPath = path.join(directory, "source-video");
    try {
      await mkdir(directory, { recursive: true });
      if (mediaUrl) {
        await downloadMedia(mediaUrl, inputPath);
      } else if (uploadedPath) {
        await rename(uploadedPath, inputPath);
      }
      const file = await stat(inputPath);
      if (file.size > maxVideoBytes) throw new Error("Video boyutu 250 MB sınırını aşıyor.");
      setJob(job, "queued", 7, "Video çeviriye hazırlanıyor.");
      void runJob(job, inputPath, language);
    } catch (error) {
      setJob(job, "error", 0, error instanceof Error ? error.message : "Video alınamadı.");
      await rm(inputPath, { force: true });
      if (uploadedPath) await rm(uploadedPath, { force: true });
      await rm(directory, { recursive: true, force: true });
    }
  })();
});

app.get("/api/jobs/:id", (request, response) => {
  const job = jobs.get(request.params.id);
  if (!job) {
    response.status(404).json({ error: "Bu video işi bulunamadı veya sunucu yeniden başlatıldı." });
    return;
  }
  response.json({ id: job.id, status: job.status, progress: job.progress, message: job.message });
});

app.get("/api/jobs/:id/download", async (request, response) => {
  const job = jobs.get(request.params.id);
  if (!job?.downloadPath || job.status !== "done") {
    response.status(404).json({ error: "İndirilecek çeviri henüz hazır değil." });
    return;
  }
  response.sendFile(job.downloadPath, {
    headers: { "Content-Disposition": "inline; filename=\"sesli-ceviri.mp4\"" },
  });
});

app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
  if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
    response.status(413).json({ error: "Video boyutu 250 MB sınırını aşıyor." });
    return;
  }
  console.error("SesliFilm request failed:", error);
  response.status(500).json({ error: "İstek işlenirken bir sunucu hatası oluştu." });
});

await mkdir(path.join(workDirectory, "jobs"), { recursive: true });
await mkdir(path.join(workDirectory, "uploads"), { recursive: true });
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, job] of jobs) {
    if (job.updatedAt < cutoff && !["queued", "downloading", "translating", "encoding"].includes(job.status)) {
      jobs.delete(id);
      void rm(job.directory, { recursive: true, force: true });
    }
  }
}, 15 * 60 * 1000).unref();

app.listen(port, () => {
  console.log(`SesliFilm listening on port ${port}`);
});
