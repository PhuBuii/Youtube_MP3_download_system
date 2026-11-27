// Three plain-language quality levels shown on the first visit, so a listener
// does not need to know Opus/AAC/bitrate to get a file their player can play.
import type { DownloadChoice } from "./types";

export type Tier = "he" | "basic" | "custom";
export type QualityPreference = { tier: Tier; presetKey?: string };

export const QUALITY_STORAGE_KEY = "pb-media-fetch-quality";

export function presetKey(choice: DownloadChoice): string {
  if (choice.keepCodec) return `${choice.mediaType}-original${choice.codec ? `-${choice.codec}` : ""}`;
  return `${choice.mediaType}-${choice.bitrate ?? choice.resolution ?? ""}`;
}

export type TierInfo = {
  id: Tier;
  name: string;
  format: string;
  benefit: string;
  size: string;
  /** Fixed format for he/basic; custom keeps whatever the user picks. */
  presetKey?: string;
};

export const TIERS: TierInfo[] = [
  {
    id: "he",
    name: "Cao cấp (HE)",
    format: "Gốc AAC .m4a",
    benefit: "Giữ nguyên luồng gốc, không nén lại; có tên bài và ảnh bìa. Phát được trên Walkman, iPhone, Apple Music.",
    size: "~1 MB/phút",
    presetKey: "audio-original-aac",
  },
  {
    id: "basic",
    name: "Bình dân",
    format: "MP3 320 kbps",
    benefit: "Phát được ở mọi máy và mọi app.",
    size: "~2,4 MB/phút",
    presetKey: "audio-320k",
  },
  {
    id: "custom",
    name: "Khác",
    format: "Tự chỉnh",
    benefit: "Opus gốc, các mức MP3, video và tùy chọn nâng cao.",
    size: "Tùy định dạng",
  },
];

const DEFAULT_TIER = TIERS[0];

export function tierInfo(tier: Tier): TierInfo {
  return TIERS.find((t) => t.id === tier) ?? DEFAULT_TIER;
}

/** Saved preference from localStorage; anything unreadable counts as a first visit (null). */
export function parseSavedPreference(raw: string | null, validKeys: string[]): QualityPreference | null {
  if (!raw) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { tier, presetKey: key } = data as { tier?: unknown; presetKey?: unknown };
  if (tier === "he" || tier === "basic") return { tier };
  if (tier !== "custom") return null;
  // A format that no longer exists (renamed preset) falls back to the safe default.
  return typeof key === "string" && validKeys.includes(key) ? { tier, presetKey: key } : { tier: "he" };
}

/** The download format a preference stands for; no preference yet means HE. */
export function choiceFor(pref: QualityPreference | null, choices: DownloadChoice[]): DownloadChoice {
  const key = pref?.tier === "custom" ? pref.presetKey : tierInfo(pref?.tier ?? "he").presetKey;
  return (
    choices.find((c) => presetKey(c) === key) ??
    choices.find((c) => presetKey(c) === DEFAULT_TIER.presetKey) ??
    choices[0]
  );
}

/** The original-stream preset saves .opus, which Walkman, iPhone and Apple Music cannot play. */
export function isOpusChoice(choice: DownloadChoice): boolean {
  return Boolean(choice.keepCodec && !choice.codec && choice.mediaType === "audio");
}

/**
 * Same song in the same format = same job. A stream picked by hand counts by its
 * format id; "Tải file gốc" is a different file from the processed one.
 */
export function jobKey(videoId: string, choice: DownloadChoice, useOriginal = false): string {
  const format = choice.formatId ? `${choice.mediaType}-f${choice.formatId}` : presetKey(choice);
  return `${videoId}|${format}${useOriginal ? "|original" : ""}`;
}
