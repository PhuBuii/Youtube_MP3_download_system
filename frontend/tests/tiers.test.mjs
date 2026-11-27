import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/tiers.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const tiers = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

// Mirrors the preset list in App.tsx.
const choices = [
  { mediaType: "audio", keepCodec: true, label: "Chất lượng gốc (không nén lại)" },
  { mediaType: "audio", keepCodec: true, codec: "aac", label: "Gốc AAC .m4a" },
  { mediaType: "audio", bitrate: "320k" },
  { mediaType: "audio", bitrate: "128k" },
  { mediaType: "video", resolution: "720p" },
];
const keys = choices.map(tiers.presetKey);

test("presetKey names original streams, bitrates and resolutions", () => {
  assert.deepEqual(keys, ["audio-original", "audio-original-aac", "audio-320k", "audio-128k", "video-720p"]);
});

test("HE tier is the original AAC stream, Bình dân is MP3 320k", () => {
  assert.equal(tiers.presetKey(tiers.choiceFor({ tier: "he" }, choices)), "audio-original-aac");
  assert.equal(tiers.presetKey(tiers.choiceFor({ tier: "basic" }, choices)), "audio-320k");
  assert.equal(tiers.choiceFor({ tier: "custom", presetKey: "audio-original" }, choices), choices[0]);
  // no preference yet: download as HE
  assert.equal(tiers.presetKey(tiers.choiceFor(null, choices)), "audio-original-aac");
});

test("every tier has a name, format, benefit and size shown on its card", () => {
  assert.deepEqual(tiers.TIERS.map((t) => t.id), ["he", "basic", "custom"]);
  for (const t of tiers.TIERS) {
    for (const field of ["name", "format", "benefit", "size"]) assert.ok(t[field], `${t.id}.${field}`);
  }
});

test("parseSavedPreference reads a valid saved choice", () => {
  assert.deepEqual(tiers.parseSavedPreference('{"tier":"basic"}', keys), { tier: "basic" });
  assert.deepEqual(tiers.parseSavedPreference('{"tier":"he","presetKey":"x"}', keys), { tier: "he" });
  assert.deepEqual(tiers.parseSavedPreference('{"tier":"custom","presetKey":"video-720p"}', keys), {
    tier: "custom",
    presetKey: "video-720p",
  });
});

test("parseSavedPreference treats missing or broken data as a first visit", () => {
  for (const raw of [null, "", "not json", "42", "null", '{"tier":"lossless"}', "[]"]) {
    assert.equal(tiers.parseSavedPreference(raw, keys), null, String(raw));
  }
});

test("a custom choice whose format no longer exists falls back to HE", () => {
  assert.deepEqual(tiers.parseSavedPreference('{"tier":"custom","presetKey":"audio-999k"}', keys), { tier: "he" });
  assert.deepEqual(tiers.parseSavedPreference('{"tier":"custom"}', keys), { tier: "he" });
});

test("isOpusChoice flags the original stream that Walkman and Apple cannot play", () => {
  assert.equal(tiers.isOpusChoice(choices[0]), true);
  assert.equal(tiers.isOpusChoice(choices[1]), false);
  assert.equal(tiers.isOpusChoice(choices[2]), false);
});

test("jobKey: same song + same format collide, any difference does not", () => {
  const k = (id, choice, orig) => tiers.jobKey(id, choice, orig);
  assert.equal(k("abc", choices[2]), k("abc", { mediaType: "audio", bitrate: "320k" }));
  assert.notEqual(k("abc", choices[2]), k("abc", choices[3]), "other bitrate");
  assert.notEqual(k("abc", choices[2]), k("xyz", choices[2]), "other song");
  assert.notEqual(k("abc", choices[1]), k("abc", choices[1], true), "original file vs processed");
  assert.notEqual(
    k("abc", { mediaType: "audio", formatId: "251" }),
    k("abc", { mediaType: "audio", formatId: "140" }),
    "hand-picked streams by format id",
  );
});
