// Downloads a googlevideo stream in Range-requested chunks.
//
// YouTube throttles a plain GET of a whole stream to roughly real-time speed
// (~32 KB/s measured), while requests with a Range header of a few MB come back at
// full speed (MB/s). yt-dlp works around this the same way (http_chunk_size).

export const CHUNK_SIZE = 10 * 1024 * 1024;

export type RangedFetchOptions = {
  signal?: AbortSignal;
  /** Abort when no bytes arrive for this long (reset on every chunk of data). */
  idleTimeoutMs: number;
  /** 0-100, only called when the total size is known. */
  onProgress?: (percent: number) => void;
  chunkSize?: number;
  fetchImpl?: typeof fetch;
  /**
   * Wraps each Range request (e.g. withReconnect from reconnect.ts). A retried
   * request resumes at the first byte not yet received.
   */
  retry?: <T>(fn: () => Promise<T>) => Promise<T>;
};

export type RangedFetchResult = {
  parts: Uint8Array[];
  size: number;
  contentType: string | null;
};

export class IdleTimeoutError extends Error {
  constructor(seconds: number) {
    super(`Stream không nhận thêm dữ liệu trong ${seconds} giây. Hãy bấm thử lại.`);
    this.name = "IdleTimeoutError";
  }
}

/** "bytes 0-1023/4096" -> 4096 (undefined when unknown, e.g. "bytes 0-1023/*"). */
export function totalFromContentRange(header: string | null): number | undefined {
  const match = header?.match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) : undefined;
}

export async function fetchInChunks(
  url: string,
  options: RangedFetchOptions,
): Promise<RangedFetchResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const chunkSize = options.chunkSize ?? CHUNK_SIZE;
  const retry = options.retry ?? (<T,>(fn: () => Promise<T>) => fn());
  const parts: Uint8Array[] = [];
  let received = 0;
  let total: number | undefined;
  let contentType: string | null = null;

  /** One Range request from `received`; bytes read before a failure are kept. */
  async function fetchChunk(): Promise<"more" | "end"> {
    // Fresh idle timer per request: an aborted signal cannot be reused for a retry.
    const idle = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), options.idleTimeoutMs);
    };
    const signal = options.signal
      ? AbortSignal.any([options.signal, idle.signal])
      : idle.signal;

    try {
      resetIdle();
      const before = received;
      const end = received + chunkSize - 1;
      const response = await doFetch(url, {
        signal,
        headers: { Range: `bytes=${received}-${end}` },
      });
      if (response.status === 416) return "end"; // asked past the end
      if (!response.ok || !response.body) {
        throw Object.assign(
          new Error(
            `Không tải được stream: ${response.status}. Direct URL có thể đã hết hạn, hãy bấm thử lại.`,
          ),
          { status: response.status },
        );
      }
      contentType ??= response.headers.get("content-type");
      // 200 = the server ignored Range and is sending the whole file.
      const wholeFile = response.status !== 206;
      if (wholeFile) {
        total = Number(response.headers.get("content-length") || 0) || undefined;
        // A resumed request answered with the whole file: start over, do not append.
        parts.length = 0;
        received = 0;
      } else {
        total ??= totalFromContentRange(response.headers.get("content-range"));
      }

      const start = received;
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        resetIdle();
        parts.push(value);
        received += value.byteLength;
        if (total) options.onProgress?.(Math.min(100, (received / total) * 100));
      }

      if (wholeFile) return "end";
      // Unknown total: a short (or empty) chunk means we reached the end.
      if (total === undefined && received - before < chunkSize) return "end";
      if (received === start) return "end";
      return "more";
    } catch (error) {
      if (idle.signal.aborted && !options.signal?.aborted) {
        throw new IdleTimeoutError(options.idleTimeoutMs / 1000);
      }
      throw error;
    } finally {
      clearTimeout(idleTimer);
    }
  }

  while (total === undefined || received < total) {
    if ((await retry(fetchChunk)) === "end") break;
  }

  options.onProgress?.(100);
  return { parts, size: received, contentType };
}
