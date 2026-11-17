export function formatDuration(totalSeconds?: number | null): string {
  if (!totalSeconds) return "--:--";
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${minutes}:${ss}`;
}

/** True when a YouTube URL points at a playlist (has a non-empty `list=` param). */
export function isPlaylistUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    const isYoutube =
      host === "youtu.be" ||
      host === "youtube.com" ||
      host.endsWith(".youtube.com");
    return isYoutube && Boolean(url.searchParams.get("list")?.trim());
  } catch {
    return false;
  }
}

export function safeFilename(value: string, extension: string): string {
  const basename = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
  return `${basename || "pb-media"}.${extension}`;
}
