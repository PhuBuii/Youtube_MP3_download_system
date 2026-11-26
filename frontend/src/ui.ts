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
