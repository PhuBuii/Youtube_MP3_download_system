// Small pure helpers for user-facing text, kept out of App.tsx so they can be tested.

export const APP_NAME = "PB Media Fetch";

export type TitleStats = { running: number; queued: number; done: number; total: number };

/** Browser tab title: progress while working, a done marker once everything finished. */
export function tabTitle({ running, queued, done, total }: TitleStats, base = APP_NAME): string {
  if (total === 0) return base;
  if (running + queued > 0) return `(${done}/${total}) ${base}`;
  if (done > 0) return `✓ Xong ${done} bài · ${base}`;
  return base;
}

/** Confirmation text for "Dọn": what will be removed, and that saved files are safe. */
export function clearSummary(finished: number, storedLabel?: string | null): string {
  const size = storedLabel ? ` (${storedLabel})` : "";
  return `Xóa ${finished} file đã xong/lỗi${size} khỏi trình duyệt? File đã lưu về máy không bị ảnh hưởng.`;
}

/** "Opus 152 kbps · 48 kHz": what YouTube actually delivered, for listeners who care. */
export function describeSource(part?: { acodec?: string | null; abr?: number | null; asr?: number | null } | null): string | undefined {
  if (!part?.acodec) return undefined;
  const codec = part.acodec.startsWith("opus")
    ? "Opus"
    : part.acodec.startsWith("mp4a")
      ? "AAC"
      : part.acodec.split(".")[0].toUpperCase();
  const bits = [codec + (part.abr ? ` ${Math.round(part.abr)} kbps` : "")];
  if (part.asr) bits.push(`${Math.round(part.asr / 100) / 10} kHz`);
  return bits.join(" · ");
}

/** Shown on the playlist card when the backend fetched only the first N entries. */
export function truncationNotice(info: { truncated?: boolean; total_available?: number | null; total: number; skipped?: number }): string | undefined {
  if (!info.truncated) return undefined;
  const fetched = info.total + (info.skipped ?? 0);
  return info.total_available
    ? `Chỉ lấy ${fetched}/${info.total_available} bài đầu của playlist.`
    : `Chỉ lấy ${fetched} bài đầu; playlist có thể còn bài sau đó.`;
}

/** One-time warning when the browser refused to keep a finished file. */
export function storageFullMessage(storedLabel?: string | null): string {
  const held = storedLabel ? ` (đang giữ ${storedLabel})` : "";
  return `Bộ nhớ trình duyệt đã đầy${held}. File mới vẫn tải về máy nhưng không được giữ lại trong trình duyệt: tải lại trang sẽ mất bản sao này. Bấm Dọn để giải phóng chỗ.`;
}
