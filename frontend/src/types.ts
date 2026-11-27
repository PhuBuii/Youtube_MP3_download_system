export type SearchItem = {
  id: string;
  url: string;
  title: string;
  thumbnail?: string | null;
  duration?: number | null;
  channel?: string | null;
};

export type PlaylistInfo = {
  id: string;
  url: string;
  title: string;
  channel?: string | null;
  thumbnail?: string | null;
  total: number;
  skipped: number;
  /** Backend fetched only the first playlist_max_items entries. */
  truncated?: boolean;
  total_available?: number | null;
  entries: SearchItem[];
};

export type FormatItem = {
  format_id: string;
  label: string;
  ext?: string | null;
  type: "audio" | "video";
  abr?: number | null;
  vbr?: number | null;
  height?: number | null;
  fps?: number | null;
  filesize?: number | null;
  has_audio: boolean;
  has_video: boolean;
};

export type Metadata = {
  id: string;
  url: string;
  title: string;
  thumbnail?: string | null;
  duration?: number | null;
  channel?: string | null;
  audio_formats: FormatItem[];
  video_formats: FormatItem[];
};

export type StreamPart = {
  kind: "audio" | "video";
  url: string;
  ext?: string | null;
  format_id: string;
  acodec?: string | null;
  abr?: number | null;
  asr?: number | null;
};

export type ExtractStreamResponse = {
  title: string;
  requested_format: string;
  stream_url: string;
  streams: StreamPart[];
};

export type DownloadChoice = {
  mediaType: "audio" | "video";
  /** Keep YouTube's best audio stream as-is (remux + tags, no re-encode). */
  keepCodec?: boolean;
  /** With keepCodec: require AAC/.m4a (Sony Walkman, Apple cannot play Opus). */
  codec?: "aac";
  bitrate?: "320k" | "256k" | "128k" | "64k";
  resolution?: "1080p" | "720p" | "480p" | "360p";
  formatId?: string;
  label?: string;
  ext?: string | null;
  filesize?: number | null;
  hasAudio?: boolean;
  hasVideo?: boolean;
};

export type DiagnosticStatus = "idle" | "checking" | "ok" | "warning" | "error";

export type DiagnosticItem = {
  id: string;
  label: string;
  detail: string;
  status: DiagnosticStatus;
};
