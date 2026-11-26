import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/tags.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const tags = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

test("cleanArtist drops YouTube's ' - Topic' suffix", () => {
  assert.equal(tags.cleanArtist("Phan Mạnh Quỳnh - Topic"), "Phan Mạnh Quỳnh");
  assert.equal(tags.cleanArtist("ACV"), "ACV");
  assert.equal(tags.cleanArtist("  "), undefined);
  assert.equal(tags.cleanArtist(null), undefined);
});

test("coverUrlFor builds an hqdefault URL only for plausible ids", () => {
  assert.equal(tags.coverUrlFor("k9QE7Wgr8rY"), "https://i.ytimg.com/vi/k9QE7Wgr8rY/hqdefault.jpg");
  assert.equal(tags.coverUrlFor("../evil"), undefined);
  assert.equal(tags.coverUrlFor(undefined), undefined);
});

test("buildMp3Tags for a playlist item", () => {
  assert.deepEqual(
    { ...tags.buildMp3Tags({ title: " Bài hát ", channel: "Ca sĩ - Topic", videoId: "abcdefghijk", album: "Chill", trackNumber: 3, trackTotal: 58 }) },
    { title: "Bài hát", artist: "Ca sĩ", album: "Chill", track: "3/58", coverUrl: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg" },
  );
});

test("buildMp3Tags for a single video has no album or track", () => {
  const result = tags.buildMp3Tags({ title: "Song", channel: null, videoId: "abcdefghijk" });
  assert.equal(result.album, undefined);
  assert.equal(result.track, undefined);
  assert.equal(result.artist, undefined);
});

test("coverCrop takes the centred square of the 16:9 picture in hqdefault", () => {
  assert.deepEqual({ ...tags.coverCrop(480, 360) }, { sx: 105, sy: 45, size: 270 });
  assert.deepEqual({ ...tags.coverCrop(1280, 720) }, { sx: 280, sy: 0, size: 720 });
  assert.equal(tags.coverCrop(100, 100).size, 56);
});

test("flacPictureBase64 builds a valid front-cover FLAC picture block", () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const block = Buffer.from(tags.flacPictureBase64(jpeg, 270, 270), "base64");
  assert.equal(block.readUInt32BE(0), 3); // front cover
  assert.equal(block.readUInt32BE(4), 10); // "image/jpeg"
  assert.equal(block.subarray(8, 18).toString(), "image/jpeg");
  assert.equal(block.readUInt32BE(18), 0); // no description
  assert.equal(block.readUInt32BE(22), 270);
  assert.equal(block.readUInt32BE(26), 270);
  assert.equal(block.readUInt32BE(38), 4); // data length
  assert.deepEqual([...block.subarray(42)], [...jpeg]);
});

test("listThumbFor uses the small 320px thumbnail", () => {
  assert.equal(tags.listThumbFor("k9QE7Wgr8rY"), "https://i.ytimg.com/vi/k9QE7Wgr8rY/mqdefault.jpg");
  assert.equal(tags.listThumbFor("bad id!"), undefined);
});
