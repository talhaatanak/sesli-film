import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import WebSocket from "ws";
import { isPublicAddress, parseMediaUrl } from "./security.js";

const app = express();
const ffmpegPath: string | null = createRequire(import.meta.url)("ffmpeg-static");
const port = Number(process.env.PORT) || 3000;
const publicDirectory = path.resolve(process.cwd(), "public");
const workDirectory = path.join(tmpdir(), "seslifilm");
const maxVideoBytes = 250 * 1024 * 1024;
const maxVideoSeconds = 60 * 60;
const languages = new Set(["tr", "en", "es", "fr", "de", "it", "pt", "ar", "ru", "ja", "ko", "zh", "hi", "nl"]);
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

async function downloadMedia(url: URL, destination: string): Promise<void> {
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  const address = addresses.find((item) => isPublicAddress(item.address));
  if (!address || addresses.some((item) => !isPublicAddress(item.address))) {
    throw new Error("Bağlantı güvenli bir herkese açık sunucuya yönelmiyor.");
  }

  await new Promise<void>((resolve, reject) => {
    let bytes = 0;
    const output = createWriteStream(destination, { flags: "wx" });
    const request = httpsRequest(url, {
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
      timeout: 30_000,
      maxHeaderSize: 16 * 1024,
    }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error("Video bağlantısı doğrudan bir dosya döndürmelidir; yönlendirme kabul edilmez."));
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
      output.destroy();
      reject(error);
    });
    request.end();
  });
}

function sendSocketEvent(socket: WebSocket, event: object): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.send(JSON.stringify(event), (error) => error ? reject(error) : resolve());
  });
}

function waitFor<T>(promise: Promise<T>, timeoutMs: number, description: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => reject(new Error(`${description} zaman aşımına uğradı.`)), timeoutMs).unref();
    }),
  ]);
}

async function translateVideo(job: Job, inputPath: string, language: string, duration: number, hasAudio: boolean): Promise<void> {
  if (!ffmpegPath) throw new Error("FFmpeg medya aracı bu sunucuda bulunamadı.");
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Sesli çeviri servisi henüz yapılandırılmadı (OPENAI_API_KEY).");

  const pcmPath = path.join(job.directory, "translation.pcm");
  const outputPath = path.join(job.directory, "sesli-ceviri.mp4");
  const pcmOutput = createWriteStream(pcmPath, { flags: "wx" });
  const socket = new WebSocket("wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate", {
    headers: { Authorization: `Bearer ${apiKey}` },
    handshakeTimeout: 20_000,
  });
  let closed = false;
  let receivedBytes = 0;
  let translatedBytes = 0;
  let settleSession!: () => void;
  let failSession!: (error: Error) => void;
  let settleUpdated!: () => void;
  let failUpdated!: (error: Error) => void;
  const sessionClosed = new Promise<void>((resolve, reject) => {
    settleSession = resolve;
    failSession = reject;
  });
  const sessionUpdated = new Promise<void>((resolve, reject) => {
    settleUpdated = resolve;
    failUpdated = reject;
  });

  socket.on("message", (raw) => {
    let event: { type?: string; delta?: string; error?: { message?: string } };
    try {
      event = JSON.parse(raw.toString()) as typeof event;
    } catch {
      failUpdated(new Error("Çeviri servisinden geçersiz bir yanıt geldi."));
      failSession(new Error("Çeviri servisinden geçersiz bir yanıt geldi."));
      return;
    }

    if (event.type === "session.updated") settleUpdated();
    if (event.type === "session.output_audio.delta" && event.delta) {
      const chunk = Buffer.from(event.delta, "base64");
      translatedBytes += chunk.length;
      pcmOutput.write(chunk);
      job.progress = Math.min(74, 15 + Math.round(receivedBytes / (duration * 48_000) * 55));
      job.message = "Ses çevriliyor ve yeni dilde oluşturuluyor.";
      job.updatedAt = Date.now();
    }
    if (event.type === "error") {
      const error = new Error(event.error?.message || "Ses çevirisi başarısız oldu.");
      failUpdated(error);
      failSession(error);
    }
    if (event.type === "session.closed") {
      closed = true;
      settleSession();
    }
  });
  socket.once("error", (error) => {
    failUpdated(error);
    failSession(error);
  });
  socket.once("close", () => {
    if (!closed) {
      const error = new Error("Çeviri servisi oturumu beklenmedik şekilde kapattı.");
      failUpdated(error);
      failSession(error);
    }
  });

  try {
    await waitFor(new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    }), 25_000, "Çeviri bağlantısı");
    await sendSocketEvent(socket, {
      type: "session.update",
      session: { audio: { output: { language } } },
    });
    await waitFor(sessionUpdated, 20_000, "Dil ayarı");

    const ffmpeg = spawn(ffmpegPath, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      inputPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "24000",
      "-f",
      "s16le",
      "pipe:1",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const ffmpegClosed = once(ffmpeg, "close");
    let ffmpegError = "";
    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      if (ffmpegError.length < 4096) ffmpegError += chunk.toString();
    });

    let pending = Buffer.alloc(0);
    for await (const value of ffmpeg.stdout) {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
      pending = pending.length ? Buffer.concat([pending, bytes]) : bytes;
      while (pending.length >= 4800) {
        const chunk = pending.subarray(0, 4800);
        pending = pending.subarray(4800);
        await sendSocketEvent(socket, {
          type: "session.input_audio_buffer.append",
          audio: chunk.toString("base64"),
        });
        receivedBytes += chunk.length;
      }
    }
    if (pending.length > 0) {
      if (pending.length % 2 !== 0) pending = pending.subarray(0, pending.length - 1);
      if (pending.length) {
        await sendSocketEvent(socket, {
          type: "session.input_audio_buffer.append",
          audio: pending.toString("base64"),
        });
        receivedBytes += pending.length;
      }
    }
    const [ffmpegCode] = await ffmpegClosed as [number | null];
    if (ffmpegCode !== 0) throw new Error(ffmpegError.slice(-1200) || "Videonun ses parçası okunamadı.");
    if (receivedBytes === 0) throw new Error("Videoda çevrilebilecek bir ses akışı bulunamadı.");

    await sendSocketEvent(socket, { type: "session.close" });
    await waitFor(sessionClosed, 45_000, "Çeviri sonlandırma");
    pcmOutput.end();
    await once(pcmOutput, "finish");
    if (translatedBytes === 0) throw new Error("Çeviri servisi ses çıktısı üretmedi.");

    setJob(job, "encoding", 82, "Çevrilen ses videoya ekleniyor.");
    const audioInput = [
      "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", pcmPath,
    ];
    const muxArgs = hasAudio
      ? [
          "-hide_banner", "-loglevel", "error", "-i", inputPath, ...audioInput,
          "-filter_complex", "[0:a:0]volume=0.12[ambience];[ambience][1:a:0]amix=inputs=2:duration=longest:dropout_transition=2[dub]",
          "-map", "0:v:0", "-map", "[dub]", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
          "-movflags", "+faststart", outputPath,
        ]
      : [
          "-hide_banner", "-loglevel", "error", "-i", inputPath, ...audioInput,
          "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
          "-movflags", "+faststart", outputPath,
        ];
    await runProcess(ffmpegPath, muxArgs);
    job.downloadPath = outputPath;
    setJob(job, "done", 100, "Videonun sesli çevirisi hazır.");
  } finally {
    pcmOutput.destroy();
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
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
  if (!process.env.OPENAI_API_KEY) {
    response.status(503).json({ error: "Sesli çeviri servisi henüz yapılandırılmadı. Sunucu yöneticisinin OPENAI_API_KEY eklemesi gerekiyor." });
    return;
  }
  next();
}

app.get("/health", (_request, response) => response.json({ status: "ok" }));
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
    response.status(400).json({ error: "Yalnızca kimlik bilgisi içermeyen doğrudan HTTPS bağlantıları kabul edilir." });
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
  response.download(job.downloadPath, "sesli-ceviri.mp4");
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
