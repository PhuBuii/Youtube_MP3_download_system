// ID3 tags written into MP3 files, so music players and phones show the song
// title, artist, album (= playlist) and cover instead of only the file name.

export type Mp3Tags = {
  title: string;
  artist?: string;
  album?: string;
  /** "3/58" style track number (ID3 TRCK). */
  track?: string;
  /** YouTube thumbnail, fetched through the CORS proxy; optional and best-effort. */
  coverUrl?: string;
};

/** YouTube's auto-generated music channels are named "Artist - Topic". */
export function cleanArtist(channel?: string | null): string | undefined {
  const name = channel?.replace(/\s+-\s+Topic$/i, "").trim();
  return name || undefined;
}

/** hqdefault exists for every video (maxresdefault does not), always JPEG. */
export function coverUrlFor(videoId?: string | null): string | undefined {
  return videoId && /^[\w-]{6,}$/.test(videoId)
    ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    : undefined;
}

export function buildMp3Tags(input: {
  title: string;
  channel?: string | null;
  videoId?: string | null;
  album?: string | null;
  trackNumber?: number;
  trackTotal?: number;
}): Mp3Tags {
  const track =
    input.trackNumber && input.trackNumber > 0
      ? input.trackTotal
        ? `${input.trackNumber}/${input.trackTotal}`
        : String(input.trackNumber)
      : undefined;
  return {
    title: input.title.trim(),
    artist: cleanArtist(input.channel),
    album: input.album?.trim() || undefined,
    track,
    coverUrl: coverUrlFor(input.videoId),
  };
}

/**
 * Square crop for a cover. hqdefault.jpg is 4:3 with black bars around a 16:9
 * frame, so take the centred square of the 16:9 picture (270x270 from 480x360).
 */
export function coverCrop(width: number, height: number): { sx: number; sy: number; size: number } {
  const size = Math.max(1, Math.floor(Math.min(width, height, (width * 9) / 16)));
  return { sx: Math.floor((width - size) / 2), sy: Math.floor((height - size) / 2), size };
}
