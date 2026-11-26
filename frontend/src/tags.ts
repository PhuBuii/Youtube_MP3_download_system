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

/**
 * Ogg/Opus has no ID3; covers go in a METADATA_BLOCK_PICTURE comment holding a
 * base64 FLAC picture block (big-endian fields). Type 3 = front cover.
 */
export function flacPictureBase64(jpeg: Uint8Array, width: number, height: number): string {
  const mime = new TextEncoder().encode("image/jpeg");
  const block = new Uint8Array(32 + mime.length + jpeg.length);
  const view = new DataView(block.buffer);
  let offset = 0;
  const u32 = (value: number) => {
    view.setUint32(offset, value, false);
    offset += 4;
  };
  u32(3); // picture type: front cover
  u32(mime.length);
  block.set(mime, offset);
  offset += mime.length;
  u32(0); // description length (empty)
  u32(width);
  u32(height);
  u32(24); // colour depth
  u32(0); // indexed colours (none)
  u32(jpeg.length);
  block.set(jpeg, offset);
  let binary = "";
  for (let i = 0; i < block.length; i += 0x8000) {
    binary += String.fromCharCode(...block.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Small list thumbnail (320x180); the full-size thumbnail can be a 1280 px image. */
export function listThumbFor(videoId?: string | null): string | undefined {
  return videoId && /^[\w-]{6,}$/.test(videoId)
    ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
    : undefined;
}
