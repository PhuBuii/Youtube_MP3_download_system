import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

// transcoder.ts imports FFmpeg; stub every require so only the pure helpers load.
const source = await readFile(new URL("../src/transcoder.ts", import.meta.url), "utf8");
const output = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const exports = {};
vm.runInContext(output, vm.createContext({ exports, require: () => ({}) }));

test("default MP3 encode keeps LAME's default quality", () => {
  assert.deepEqual(
    [...exports.mp3Args("audio-0.webm", "128k")],
    ["-i", "audio-0.webm", "-vn", "-b:a", "128k", "output.mp3"],
  );
});

test("fast encode adds compression_level 7 before the output", () => {
  const args = [...exports.mp3Args("a.m4a", "320k", true)];
  assert.deepEqual(args.slice(args.indexOf("-compression_level"), args.indexOf("-compression_level") + 2), ["-compression_level", "7"]);
  assert.equal(args.at(-1), "output.mp3");
  assert.ok(args.includes("320k"));
});

const TAGS = { title: "Bài 1", artist: "Ca sĩ", album: "Playlist", track: "1/2" };

test("tags without a cover: metadata + ID3v2.3, no video stream", () => {
  const args = [...exports.mp3Args("a.webm", "128k", false, TAGS)];
  assert.deepEqual(args.slice(0, 5), ["-i", "a.webm", "-map", "0:a", "-vn"]);
  for (const pair of ["title=Bài 1", "artist=Ca sĩ", "album=Playlist", "track=1/2"]) {
    assert.equal(args[args.indexOf(pair) - 1], "-metadata");
  }
  assert.equal(args[args.indexOf("-id3v2_version") + 1], "3");
  assert.equal(args.at(-1), "output.mp3");
});

test("cover is added by stream copy only (no image encoder in wasm)", () => {
  const args = [...exports.coverMuxArgs("output.mp3", "cover.jpg", "tagged.mp3")];
  assert.deepEqual(args.slice(0, 4), ["-i", "output.mp3", "-i", "cover.jpg"]);
  assert.equal(args[args.indexOf("-c") + 1], "copy");
  assert.ok(!args.includes("mjpeg"));
  assert.equal(args[args.indexOf("-disposition:v") + 1], "attached_pic");
  assert.equal(args.at(-1), "tagged.mp3");
});

test("tagged encode never maps a video stream", () => {
  const args = [...exports.mp3Args("a.webm", "128k", true, { title: "T" })];
  assert.ok(args.includes("-vn"));
  assert.ok(args.includes("-compression_level"));
  assert.ok(!args.some((a) => a.startsWith("artist=")));
});

test("original quality: Opus goes to .opus, AAC to .m4a", () => {
  assert.deepEqual({ ...exports.remuxContainer("webm", "opus") }, { ext: "opus", mime: "audio/ogg" });
  assert.deepEqual({ ...exports.remuxContainer("m4a", "mp4a.40.2") }, { ext: "m4a", mime: "audio/mp4" });
  assert.equal(exports.remuxContainer("webm", null).ext, "opus");
});

test("remux copies the audio bit-for-bit and only adds our tags", () => {
  const args = [...exports.remuxArgs("audio-0.webm", "output.opus", { title: "Bài", track: "2/9" }, "QUJD")];
  assert.equal(args[args.indexOf("-c:a") + 1], "copy");
  assert.ok(!args.includes("-b:a"));
  assert.equal(args[args.indexOf("-map_metadata") + 1], "-1");
  assert.ok(args.includes("title=Bài") && args.includes("track=2/9"));
  assert.ok(args.includes("METADATA_BLOCK_PICTURE=QUJD"));
  assert.equal(args.at(-1), "output.opus");
});

test("cover mux for m4a has no ID3 flag", () => {
  assert.ok(!exports.coverMuxArgs("o.m4a", "c.jpg", "t.m4a", false).includes("-id3v2_version"));
  assert.ok(exports.coverMuxArgs("o.mp3", "c.jpg", "t.mp3").includes("-id3v2_version"));
});

test("AAC fallback encodes once to 256k AAC in .m4a", () => {
  const args = [...exports.aacEncodeArgs("audio-0.webm", "output.m4a", { title: "T" })];
  assert.equal(args[args.indexOf("-c:a") + 1], "aac");
  assert.equal(args[args.indexOf("-b:a") + 1], "256k");
  assert.equal(args.at(-1), "output.m4a");
});
