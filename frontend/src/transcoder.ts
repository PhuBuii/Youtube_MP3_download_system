// Transcodes YouTube streams with FFmpeg.wasm.
//
// This used to be a dedicated Web Worker, but FFmpeg.wasm already runs ffmpeg on its
// own internal worker. Nesting that worker inside ours hangs ffmpeg.load() forever
// (seen in Chrome with COOP/COEP on), so this now runs on the main thread and only
// coordinates: fetching via the CORS proxy is async and the heavy work stays off-thread.
// It keeps the old worker message protocol so the queue code did not need to change.
import { FFmpeg } from "@ffmpeg/ffmpeg";

import type { DownloadChoice, StreamPart } from "./types";

type ProgressStage = "init" | "download" | "write" | "transcode" | "package";

export type TranscoderRequest =
  | { type: "PRELOAD" }
  | {
      type: "TRANSCODE";
      streams: StreamPart[];
      choice: DownloadChoice;
      corsProxyUrl: string;
    };

export type TranscoderMessage =
  | { type: "READY" }
  | {
      type: "PROGRESS";
      progress: number;
      stage?: string;
      phase?: ProgressStage;
      detail?: string;
    }
  | { type: "DONE"; buffer: ArrayBuffer; mimeType: string; extension: string }
  | { type: "ERROR"; error: string };

export type Transcoder = {
  onmessage: ((event: { data: TranscoderMessage }) => void) | null;
  postMessage: (request: TranscoderRequest) => void;
  terminate: () => void;
};

const STREAM_IDLE_TIMEOUT_MS = 30000;
const LOAD_TIMEOUT_MS = 180000;

export function createTranscoder(): Transcoder {
  const ffmpeg = new FFmpeg();
  const abort = new AbortController();
  let loaded = false;
  let terminated = false;

  const handle: Transcoder = {
    onmessage: null,
    postMessage: (request) => {
      void run(request);
    },
    terminate: () => {
      if (terminated) return;
      terminated = true;
      abort.abort();
      ffmpeg.terminate();
    },
  };

  function emit(message: TranscoderMessage) {
    if (!terminated) handle.onmessage?.({ data: message });
  }

  function progress(stage: string, value: number, phase: ProgressStage, detail: string) {
    emit({ type: "PROGRESS", stage, progress: Math.round(value), phase, detail });
  }

  async function ensureLoaded() {
    if (loaded) return;
    progress("Đang khởi tạo FFmpeg", 1, "init", "Lần đầu có thể mất vài giây vì browser phải tải và compile FFmpeg.wasm (~32MB).");
    const baseUrl = `${window.location.origin}/ffmpeg`;
    await withTimeout(
      ffmpeg.load({
        coreURL: `${baseUrl}/ffmpeg-core.js`,
        wasmURL: `${baseUrl}/ffmpeg-core.wasm`,
        // Static copy (see scripts/copy-ffmpeg-core.mjs) so Vite dev does not rewrite it.
        classWorkerURL: `${baseUrl}/esm/worker.js`,
      }),
      LOAD_TIMEOUT_MS,
      "Không khởi tạo được FFmpeg trong 180 giây. Hãy kiểm tra /ffmpeg/ffmpeg-core.wasm và /ffmpeg/esm/worker.js trong Network tab.",
    );
    loaded = true;
    progress("FFmpeg đã sẵn sàng", 5, "init", "Đã khởi tạo xong bộ chuyển mã trong browser.");
  }

  async function run(request: TranscoderRequest) {
    try {
      if (request.type === "PRELOAD") {
        await ensureLoaded();
        emit({ type: "READY" });
        return;
      }

      await ensureLoaded();
      const { streams, choice, corsProxyUrl } = request;

      progress("Đang tải stream", 6, "download", "Đang tải dữ liệu media từ Google video server qua CORS proxy.");
      const files = await Promise.all(
        streams.map(async (stream, index) => {
          const extension = stream.ext || (stream.kind === "video" ? "mp4" : "m4a");
          const name = `${stream.kind}-${index}.${extension}`;
          const buffer = await fetchStream(corsProxyUrl, stream.url, abort.signal, (value) => {
            progress("Đang tải stream", Math.min(48, 8 + value * 0.4), "download", `Đã tải ${Math.round(value)}% stream ${stream.kind}.`);
          });
          progress("Đang ghi file vào FFmpeg", 49, "write", "Đang đưa dữ liệu vào bộ nhớ ảo của FFmpeg.wasm.");
          await ffmpeg.writeFile(name, new Uint8Array(buffer));
          return { ...stream, name };
        }),
      );

      progress("Đang chuyển mã", 50, "transcode", "FFmpeg đang xử lý trong trình duyệt. Tốc độ phụ thuộc CPU, RAM và độ dài media.");
      ffmpeg.on("progress", ({ progress: ratio }) => {
        const pct = Math.max(0, Math.min(1, ratio));
        progress("Đang chuyển mã", Math.min(98, 50 + pct * 48), "transcode", `FFmpeg đã xử lý ${Math.round(pct * 100)}% tác vụ chuyển mã.`);
      });

      if (choice.mediaType === "audio") {
        const input = files.find((file) => file.kind === "audio")?.name ?? files[0].name;
        await ffmpeg.exec(["-i", input, "-vn", "-b:a", choice.bitrate ?? "128k", "output.mp3"]);
        progress("Đang đóng gói file", 99, "package", "Đang đọc file MP3 từ FFmpeg để trình duyệt tải xuống.");
        done(await ffmpeg.readFile("output.mp3"), "audio/mpeg", "mp3");
        return;
      }

      const video = files.find((file) => file.kind === "video")?.name ?? files[0].name;
      const audio = files.find((file) => file.kind === "audio")?.name;
      const args = audio
        ? ["-i", video, "-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart", "output.mp4"]
        : ["-i", video, "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart", "output.mp4"];
      await ffmpeg.exec(args);
      progress("Đang đóng gói file", 99, "package", "Đang đọc file MP4 từ FFmpeg để trình duyệt tải xuống.");
      done(await ffmpeg.readFile("output.mp4"), "video/mp4", "mp4");
    } catch (error) {
      emit({ type: "ERROR", error: error instanceof Error ? error.message : "Chuyển mã thất bại." });
    }
  }

  function done(data: Uint8Array | string, mimeType: string, extension: string) {
    if (typeof data === "string") throw new Error("FFmpeg trả về dữ liệu dạng text thay vì binary.");
    // Copy into a plain ArrayBuffer (FFmpeg may hand back a view on a SharedArrayBuffer).
    emit({ type: "DONE", buffer: data.slice().buffer as ArrayBuffer, mimeType, extension });
  }

  return handle;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function fetchStream(
  corsProxyUrl: string,
  streamUrl: string,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
): Promise<ArrayBuffer> {
  const proxied = `${corsProxyUrl.replace(/\/$/, "")}/?url=${encodeURIComponent(streamUrl)}`;
  // Idle timeout, not a total one: long tracks on slow links must not be cut off
  // as long as bytes keep arriving.
  const idle = new AbortController();
  let idleTimer = setTimeout(() => idle.abort(), STREAM_IDLE_TIMEOUT_MS);
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => idle.abort(), STREAM_IDLE_TIMEOUT_MS);
  };

  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    const response = await fetch(proxied, { signal: AbortSignal.any([signal, idle.signal]) });
    if (!response.ok || !response.body) {
      throw new Error(`Không tải được stream: ${response.status}. Direct URL có thể đã hết hạn, hãy bấm thử lại.`);
    }
    const total = Number(response.headers.get("content-length") || 0);
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      resetIdle();
      chunks.push(value);
      received += value.byteLength;
      if (total > 0) onProgress((received / total) * 100);
    }
  } catch (error) {
    if (idle.signal.aborted && !signal.aborted) {
      throw new Error(`Stream không nhận thêm dữ liệu trong ${STREAM_IDLE_TIMEOUT_MS / 1000} giây. Hãy bấm thử lại.`);
    }
    throw error;
  } finally {
    clearTimeout(idleTimer);
  }

  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress(100);
  return merged.buffer;
}
