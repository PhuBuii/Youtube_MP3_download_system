import type {
  ExtractStreamResponse,
  Metadata,
  PlaylistInfo,
  SearchItem,
} from "./types";

export const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ?? "http://127.0.0.1:8000";

const API_TIMEOUT_MS = 30000;
// yt-dlp needs ~10-15s per video (more when several jobs run at once), and large
// playlists take a while to page through.
const EXTRACT_TIMEOUT_MS = 120000;
const PLAYLIST_TIMEOUT_MS = 120000;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function getJson<T>(path: string, timeoutMs = API_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${API_BASE_URL}${path}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new ApiError(await readErrorMessage(response), response.status);
    }
    return response.json() as Promise<T>;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("API phản hồi quá lâu. Hãy kiểm tra backend hoặc thử lại.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  const fallback = `Máy chủ trả về lỗi ${response.status}. Hãy thử lại sau ít phút.`;
  const contentType = response.headers.get("content-type") ?? "";

  if (contentType.includes("application/json")) {
    const body = (await response.json().catch(() => null)) as
      | {
          detail?:
            | string
            | unknown[]
            | {
                code?: string;
                message?: string;
                hint?: string | null;
              };
        }
      | null;
    // FastAPI request validation (422) returns a list of field errors.
    if (Array.isArray(body?.detail)) {
      return "Dữ liệu nhập chưa hợp lệ. Hãy kiểm tra lại link hoặc từ khóa.";
    }
    if (typeof body?.detail === "string" && body.detail.trim()) {
      return withDownloadHint(body.detail.trim());
    }
    if (
      body?.detail &&
      typeof body.detail === "object" &&
      typeof body.detail.message === "string"
    ) {
      const hint = body.detail.hint ? ` ${body.detail.hint}` : "";
      return withDownloadHint(`${body.detail.message}${hint}`.trim());
    }
  }

  const text = await response.text().catch(() => "");
  return withDownloadHint(text.trim() || fallback);
}

function withDownloadHint(message: string): string {
  if (/no downloadable audio stream|không có luồng âm thanh/i.test(message)) {
    return `${message} Hãy chọn "Chọn thủ công từng video..." ở mục Định dạng để xem các luồng khả dụng.`;
  }
  return message;
}

export async function searchVideos(
  query: string,
  limit = 12,
): Promise<SearchItem[]> {
  const data = await getJson<{ results: SearchItem[] }>(
    `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`,
  );
  return data.results;
}

export function getPlaylist(url: string): Promise<PlaylistInfo> {
  return getJson<PlaylistInfo>(
    `/api/playlist?url=${encodeURIComponent(url)}`,
    PLAYLIST_TIMEOUT_MS,
  );
}

export function getMetadata(url: string): Promise<Metadata> {
  return getJson<Metadata>(
    `/api/metadata?url=${encodeURIComponent(url)}`,
    EXTRACT_TIMEOUT_MS,
  );
}

export function extractStream(
  url: string,
  formatId: string,
): Promise<ExtractStreamResponse> {
  return getJson<ExtractStreamResponse>(
    `/api/extract-stream?url=${encodeURIComponent(url)}&format=${encodeURIComponent(formatId)}`,
    EXTRACT_TIMEOUT_MS,
  );
}

export function checkBackendHealth(): Promise<{ status: string }> {
  return getJson<{ status: string }>("/health");
}
