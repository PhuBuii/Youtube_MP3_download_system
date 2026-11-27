// Transcodes YouTube streams with FFmpeg.wasm.
//
// This used to be a dedicated Web Worker, but FFmpeg.wasm already runs ffmpeg on its
// own internal worker. Nesting that worker inside ours hangs ffmpeg.load() forever
// (seen in Chrome with COOP/COEP on), so this now runs on the main thread and only
// coordinates: fetching via the CORS proxy is async and the heavy work stays off-thread.
// It keeps the old worker message protocol so the queue code did not need to change.
import { FFmpeg } from "@ffmpeg/ffmpeg";

import { MAX_RECONNECTS, withReconnect } from "./reconnect";
import { fetchInChunks } from "./rangedFetch";
import { coverCrop, flacPictureBase64, type Mp3Tags } from "./tags";
import type { DownloadChoice, StreamPart } from "./types";

type ProgressStage = "init" | "download" | "write" | "transcode" | "package";

export type TranscoderRequest =
  | { type: "PRELOAD" }
  | {
      type: "TRANSCODE";
      streams: StreamPart[];
      choice: DownloadChoice;
      corsProxyUrl: string;
      /** Faster LAME setting (-q 7): ~1.5x quicker on long mixes, slightly lower quality. */
      fastEncode?: boolean;
      /** ID3 tags (+ cover) for MP3 output. */
      tags?: Mp3Tags;
    };

export type TranscoderMessage =
  | { type: "READY" }
  | {
      type: "PROGRESS";
      progress: number;
      stage?: string;
      phase?: ProgressStage;
      detail?: string;
      /** Set while waiting out a lost connection; absent once data flows again. */
      reconnect?: { attempt: number; delayMs: number };
    }
  | { type: "DONE"; buffer: ArrayBuffer; mimeType: string; extension: string }
  /** networkLost: every reconnect failed, so a fallback download would fail too. */
  | { type: "ERROR"; error: string; networkLost?: boolean };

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

  function reconnecting(value: number, attempt: number, delayMs: number) {
    emit({
      type: "PROGRESS",
      stage: "Mất kết nối",
      progress: Math.round(value),
      phase: "download",
      detail: `Mất kết nối – thử lại ${attempt}/${MAX_RECONNECTS} sau ${Math.round(delayMs / 1000)}s. Phần đã tải được giữ lại.`,
      reconnect: { attempt, delayMs },
    });
  }

  async function ensureLoaded() {
    if (loaded) return;
    progress("Đang khởi động bộ chuyển đổi", 1, "init", "Lần đầu mất vài giây để tải bộ chuyển đổi (~32 MB), các lần sau nhanh hơn.");
    const baseUrl = `${window.location.origin}/ffmpeg`;
    await withTimeout(
      ffmpeg.load({
        coreURL: `${baseUrl}/ffmpeg-core.js`,
        wasmURL: `${baseUrl}/ffmpeg-core.wasm`,
        // Static copy (see scripts/copy-ffmpeg-core.mjs) so Vite dev does not rewrite it.
        classWorkerURL: `${baseUrl}/esm/worker.js`,
      }),
      LOAD_TIMEOUT_MS,
      "Không khởi động được bộ chuyển đổi sau 180 giây. Hãy tải lại trang; nếu vẫn lỗi, mở mục Chẩn đoán kỹ thuật ở cuối trang.",
    );
    loaded = true;
    progress("Bộ chuyển đổi đã sẵn sàng", 5, "init", "Đã khởi động xong.");
  }

  async function run(request: TranscoderRequest) {
    try {
      if (request.type === "PRELOAD") {
        await ensureLoaded();
        emit({ type: "READY" });
        return;
      }

      await ensureLoaded();
      const { streams, choice, corsProxyUrl, fastEncode, tags } = request;

      progress("Đang tải", 6, "download", "Đang tải từ YouTube.");
      const files = await Promise.all(
        streams.map(async (stream, index) => {
          const extension = stream.ext || (stream.kind === "video" ? "mp4" : "m4a");
          const name = `${stream.kind}-${index}.${extension}`;
          let last = 0;
          const buffer = await fetchStream(
            corsProxyUrl,
            stream.url,
            abort.signal,
            (value) => {
              last = value;
              progress("Đang tải", Math.min(48, 8 + value * 0.4), "download", `Đã tải ${Math.round(value)}% ${stream.kind === "audio" ? "âm thanh" : "hình"}.`);
            },
            (attempt, delayMs) => reconnecting(Math.min(48, 8 + last * 0.4), attempt, delayMs),
          );
          progress("Đang chuẩn bị file", 49, "write", "Đang chuẩn bị file để xử lý.");
          await ffmpeg.writeFile(name, new Uint8Array(buffer));
          return { ...stream, name };
        }),
      );

      progress("Đang xử lý", 50, "transcode", "Xử lý ngay trên máy bạn; tốc độ tùy máy và độ dài bài.");
      ffmpeg.on("progress", ({ progress: ratio }) => {
        const pct = Math.max(0, Math.min(1, ratio));
        progress("Đang xử lý", Math.min(98, 50 + pct * 48), "transcode", `Đã xử lý ${Math.round(pct * 100)}%.`);
      });

      if (choice.mediaType === "audio" && choice.keepCodec) {
        // Listening quality first: copy YouTube's stream bit-for-bit into a proper
        // container with tags and cover. No second lossy generation.
        const source = files.find((file) => file.kind === "audio") ?? files[0];
        // AAC preset but YouTube had no AAC stream (rare): encode to AAC so the
        // file still plays on Opus-less players. Otherwise copy bit-for-bit.
        const encodeAac = choice.codec === "aac" && remuxContainer(source.ext, source.acodec).ext !== "m4a";
        const container = encodeAac ? { ext: "m4a", mime: "audio/mp4" } : remuxContainer(source.ext, source.acodec);
        const output = `output.${container.ext}`;
        const cover = tags?.coverUrl ? await fetchSquareCover(corsProxyUrl, tags.coverUrl) : null;
        const picture =
          cover && container.ext === "opus" ? flacPictureBase64(cover.data, cover.size, cover.size) : undefined;
        progress("Đang đóng gói", 80, "transcode", "Giữ nguyên luồng âm thanh gốc, chỉ gắn tên bài và ảnh bìa.");
        const code = await ffmpeg.exec(
          encodeAac ? aacEncodeArgs(source.name, output, tags) : remuxArgs(source.name, output, tags, picture),
        );
        if (code !== 0) throw new Error(`Không đóng gói được file gốc (mã lỗi ${code}).`);
        let data = await ffmpeg.readFile(output);
        if (cover && container.ext === "m4a") {
          await ffmpeg.writeFile(COVER_FILE, cover.data);
          if ((await ffmpeg.exec(coverMuxArgs(output, COVER_FILE, "tagged.m4a", false))) === 0) {
            data = await ffmpeg.readFile("tagged.m4a");
          }
        }
        done(data, container.mime, container.ext);
        return;
      }

      if (choice.mediaType === "audio") {
        const input = files.find((file) => file.kind === "audio")?.name ?? files[0].name;
        const bitrate = choice.bitrate ?? "128k";
        const code = await ffmpeg.exec(mp3Args(input, bitrate, fastEncode, tags));
        if (code !== 0) throw new Error(`Chuyển sang MP3 thất bại (mã lỗi ${code}).`);
        progress("Đang hoàn tất", 99, "package", "Đang hoàn tất file MP3.");
        // Read the tagged MP3 out first: the cover is a nice-to-have and must never
        // cost the song, even if the muxing step below crashes the wasm module.
        const mp3 = await ffmpeg.readFile("output.mp3");
        const withCover = tags?.coverUrl ? await addCover(corsProxyUrl, tags.coverUrl) : null;
        done(withCover ?? mp3, "audio/mpeg", "mp3");
        return;
      }

      const video = files.find((file) => file.kind === "video")?.name ?? files[0].name;
      const audio = files.find((file) => file.kind === "audio")?.name;
      const args = audio
        ? ["-i", video, "-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart", "output.mp4"]
        : ["-i", video, "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart", "output.mp4"];
      await ffmpeg.exec(args);
      progress("Đang hoàn tất", 99, "package", "Đang hoàn tất file MP4.");
      done(await ffmpeg.readFile("output.mp4"), "video/mp4", "mp4");
    } catch (error) {
      // A crashed wasm module rejects with a plain string (e.g. "RuntimeError: ...").
      const message =
        error instanceof Error ? error.message : typeof error === "string" && error ? error : "Chuyển mã thất bại.";
      emit({
        type: "ERROR",
        error: message,
        networkLost: error instanceof Error && error.name === "NetworkLostError",
      });
    }
  }

  /**
   * Returns output.mp3 with the YouTube thumbnail as front cover, or null on any
   * failure. The square crop is done with a canvas: FFmpeg.wasm's own mjpeg
   * encoder ran out of buffer and crashed the module ("memory access out of bounds").
   * FFmpeg then only copies streams, which needs no encoder.
   */
  async function addCover(corsProxyUrl: string, url: string): Promise<Uint8Array | null> {
    try {
      const cover = await fetchSquareCover(corsProxyUrl, url);
      if (!cover) return null;
      await ffmpeg.writeFile(COVER_FILE, cover.data);
      const code = await ffmpeg.exec(coverMuxArgs("output.mp3", COVER_FILE, "tagged.mp3"));
      if (code !== 0) return null;
      const data = await ffmpeg.readFile("tagged.mp3");
      return typeof data === "string" ? null : data;
    } catch {
      return null;
    }
  }

  /** The thumbnail as a square JPEG, or null if it cannot be fetched/decoded. */
  async function fetchSquareCover(corsProxyUrl: string, url: string) {
    try {
      const buffer = await fetchStream(corsProxyUrl, url, abort.signal, () => {}, (attempt, delayMs) =>
        reconnecting(98, attempt, delayMs),
      );
      return await squareJpeg(new Blob([buffer], { type: "image/jpeg" }));
    } catch {
      return null;
    }
  }

  function done(data: Uint8Array | string, mimeType: string, extension: string) {
    if (typeof data === "string") throw new Error("Không đọc được file kết quả.");
    // Copy into a plain ArrayBuffer (FFmpeg may hand back a view on a SharedArrayBuffer).
    emit({ type: "DONE", buffer: data.slice().buffer as ArrayBuffer, mimeType, extension });
  }

  return handle;
}

const COVER_FILE = "cover.jpg";

/** Centre-square crop of a thumbnail, re-encoded as JPEG in the browser. */
async function squareJpeg(source: Blob): Promise<{ data: Uint8Array; size: number }> {
  const bitmap = await createImageBitmap(source);
  const { sx, sy, size } = coverCrop(bitmap.width, bitmap.height);
  const canvas = new OffscreenCanvas(size, size);
  canvas.getContext("2d")?.drawImage(bitmap, sx, sy, size, size, 0, 0, size, size);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  return { data: new Uint8Array(await blob.arrayBuffer()), size };
}

/** Adds a JPEG as front cover without re-encoding anything. Exported for tests. */
export function coverMuxArgs(input: string, cover: string, output: string, id3 = true): string[] {
  return [
    "-i", input,
    "-i", cover,
    "-map", "0:a",
    "-map", "1:v",
    "-c", "copy",
    "-disposition:v", "attached_pic",
    "-metadata:s:v", "title=Album cover",
    "-metadata:s:v", "comment=Cover (front)",
    ...(id3 ? ["-id3v2_version", "3"] : []),
    output,
  ];
}

/** Where YouTube's audio goes without re-encoding: Opus -> .opus (Ogg), AAC -> .m4a. */
export function remuxContainer(ext?: string | null, acodec?: string | null) {
  const opus = acodec ? acodec.startsWith("opus") : ext === "webm";
  return opus
    ? { ext: "opus", mime: "audio/ogg" }
    : { ext: "m4a", mime: "audio/mp4" };
}

/** Stream copy with only our tags (and, for Ogg, the cover as a picture comment). */
export function remuxArgs(input: string, output: string, tags?: Mp3Tags, picture?: string): string[] {
  return [
    "-i", input,
    "-map", "0:a",
    "-c:a", "copy",
    "-map_metadata", "-1",
    ...metadataArgs(tags),
    ...(picture ? ["-metadata", `METADATA_BLOCK_PICTURE=${picture}`] : []),
    output,
  ];
}

/** Fallback for the AAC preset when the source is not AAC: one AAC encode at 256k. */
export function aacEncodeArgs(input: string, output: string, tags?: Mp3Tags): string[] {
  return [
    "-i", input,
    "-map", "0:a",
    "-c:a", "aac",
    "-b:a", "256k",
    "-map_metadata", "-1",
    ...metadataArgs(tags),
    output,
  ];
}

function metadataArgs(tags?: Mp3Tags): string[] {
  if (!tags) return [];
  return (
    [
      ["title", tags.title],
      ["artist", tags.artist],
      ["album", tags.album],
      ["track", tags.track],
    ] as const
  ).flatMap(([key, value]) => (value ? ["-metadata", `${key}=${value}`] : []));
}

/** FFmpeg arguments for the MP3 encode. Exported for tests. */
export function mp3Args(input: string, bitrate: string, fastEncode = false, tags?: Mp3Tags): string[] {
  // LAME's default algorithm quality is -q 3. -q 7 skips most of the psychoacoustic
  // search: measured 1.5-1.75x faster here at the same bitrate and file size.
  const speed = fastEncode ? ["-compression_level", "7"] : [];
  if (!tags) return ["-i", input, "-vn", ...speed, "-b:a", bitrate, "output.mp3"];

  const metadata = metadataArgs(tags);

  return [
    "-i", input,
    "-map", "0:a",
    "-vn",
    ...speed,
    "-b:a", bitrate,
    // Drop the source container's metadata (e.g. "compatible_brands") so only our tags remain.
    "-map_metadata", "-1",
    // ID3v2.3: what Windows Explorer and most phones read.
    "-id3v2_version", "3",
    ...metadata,
    "output.mp3",
  ];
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
  onReconnect: (attempt: number, delayMs: number) => void,
): Promise<ArrayBuffer> {
  const proxied = `${corsProxyUrl.replace(/\/$/, "")}/?url=${encodeURIComponent(streamUrl)}`;
  // Range chunks: a plain GET of the whole stream is throttled by YouTube (~32 KB/s).
  const { parts, size } = await fetchInChunks(proxied, {
    signal,
    idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    onProgress,
    // Lost connection: wait and resume from the last byte (up to 10 tries).
    retry: (fn) => withReconnect(fn, { signal, onAttempt: onReconnect }),
  });
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged.buffer;
}
