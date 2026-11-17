// Minimal ZIP writer (STORE method, no compression) for bundling a playlist's files.
// MP3/MP4 are already compressed, so deflate would only cost CPU. The archive is
// assembled as a Blob of parts, so file data is not copied into one huge buffer.
// Limits: classic ZIP (no ZIP64) -> each file and the whole archive must stay < 4 GB.
// Bigger playlists are split into several archives with planZipParts().

export type ZipEntry = { name: string; data: Blob };

export const MAX_ZIP_BYTES = 0xffffffff;
const END_RECORD_BYTES = 22;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = ~seed >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/** Make names unique inside the archive: "a.mp3", "a (2).mp3", ... */
export function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const key = name.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf(".");
    return dot > 0
      ? `${name.slice(0, dot)} (${count})${name.slice(dot)}`
      : `${name} (${count})`;
  });
}

/** Bytes one entry adds to an archive: local header + data + central directory record. */
function entryBytes(nameBytes: number, size: number): number {
  return 30 + 46 + 2 * nameBytes + size;
}

/**
 * Group entries (in order) into archives that each stay under `limit` bytes.
 * Returns index lists, e.g. [[0, 1, 2], [3, 4]]. One part when everything fits.
 */
export function planZipParts(
  entries: { name: string; size: number }[],
  limit = MAX_ZIP_BYTES,
): number[][] {
  const encoder = new TextEncoder();
  const parts: number[][] = [];
  let current: number[] = [];
  let used = END_RECORD_BYTES;
  entries.forEach((entry, index) => {
    const bytes = entryBytes(encoder.encode(entry.name).length, entry.size);
    if (END_RECORD_BYTES + bytes > limit) {
      throw new Error(`File "${entry.name}" lớn hơn 4 GB, không thể đưa vào ZIP. Hãy tải riêng file này.`);
    }
    if (current.length > 0 && used + bytes > limit) {
      parts.push(current);
      current = [];
      used = END_RECORD_BYTES;
    }
    current.push(index);
    used += bytes;
  });
  if (current.length > 0) parts.push(current);
  return parts;
}

export async function buildZip(entries: ZipEntry[], now = new Date()): Promise<Blob> {
  const encoder = new TextEncoder();
  const { time, date } = dosDateTime(now);
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  const names = uniqueNames(entries.map((entry) => entry.name));
  for (let index = 0; index < entries.length; index += 1) {
    const data = entries[index].data;
    const name = encoder.encode(names[index]);
    const crc = crc32(new Uint8Array(await data.arrayBuffer()));
    const size = data.size;
    if (offset + size > MAX_ZIP_BYTES) {
      throw new Error("Playlist quá lớn để nén ZIP (> 4 GB). Hãy tải từng file.");
    }

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header signature
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // flag: UTF-8 file names
    lv.setUint16(8, 0, true); // method: store
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true); // compressed size
    lv.setUint32(22, size, true); // uncompressed size
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true); // extra length
    local.set(name, 30);

    const header = new Uint8Array(46 + name.length);
    const cv = new DataView(header.buffer);
    cv.setUint32(0, 0x02014b50, true); // central directory signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true); // local header offset
    header.set(name, 46);

    parts.push(local, data);
    central.push(header);
    offset += local.length + size;
  }

  const centralSize = central.reduce((sum, item) => sum + item.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); // end of central directory
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  // Every part is backed by a plain ArrayBuffer (never shared), so the cast is safe.
  return new Blob([...parts, ...central, end] as BlobPart[], { type: "application/zip" });
}
