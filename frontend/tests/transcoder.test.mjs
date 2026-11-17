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
