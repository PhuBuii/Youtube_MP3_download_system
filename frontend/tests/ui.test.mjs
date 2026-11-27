import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/ui.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const ui = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

test("tabTitle shows progress while jobs are running or queued", () => {
  assert.equal(ui.tabTitle({ running: 3, queued: 40, done: 12, total: 58 }), "(12/58) PB Media Fetch");
  assert.equal(ui.tabTitle({ running: 0, queued: 1, done: 0, total: 1 }), "(0/1) PB Media Fetch");
});

test("tabTitle marks completion and falls back to the app name", () => {
  assert.equal(ui.tabTitle({ running: 0, queued: 0, done: 58, total: 58 }), "✓ Xong 58 bài · PB Media Fetch");
  assert.equal(ui.tabTitle({ running: 0, queued: 0, done: 0, total: 0 }), "PB Media Fetch");
  // only errors/cancelled left: no misleading "Xong"
  assert.equal(ui.tabTitle({ running: 0, queued: 0, done: 0, total: 2 }), "PB Media Fetch");
});

test("clearSummary states count, size and that saved files are safe", () => {
  assert.equal(
    ui.clearSummary(39, "528 MB"),
    "Xóa 39 file đã xong/lỗi (528 MB) khỏi trình duyệt? File đã lưu về máy không bị ảnh hưởng.",
  );
  assert.ok(!ui.clearSummary(2, null).includes("("));
});

test("describeSource names the real codec, bitrate and sample rate", () => {
  assert.equal(ui.describeSource({ acodec: "opus", abr: 152.3, asr: 48000 }), "Opus 152 kbps · 48 kHz");
  assert.equal(ui.describeSource({ acodec: "mp4a.40.2", abr: 129.5, asr: 44100 }), "AAC 130 kbps · 44.1 kHz");
  assert.equal(ui.describeSource({ acodec: null }), undefined);
});

test("truncationNotice says how many of how many were fetched", () => {
  assert.equal(ui.truncationNotice({ truncated: true, total_available: 412, total: 297, skipped: 3 }), "Chỉ lấy 300/412 bài đầu của playlist.");
  assert.equal(ui.truncationNotice({ truncated: true, total_available: null, total: 300 }), "Chỉ lấy 300 bài đầu; playlist có thể còn bài sau đó.");
  assert.equal(ui.truncationNotice({ truncated: false, total_available: 58, total: 58 }), undefined);
  assert.equal(ui.truncationNotice({ total: 10 }), undefined, "older backend without the flag");
});

test("storageFullMessage names the space held and the way out", () => {
  const text = ui.storageFullMessage("1.2 GB");
  assert.ok(text.includes("đang giữ 1.2 GB"));
  assert.ok(text.includes("Dọn"));
  assert.ok(!ui.storageFullMessage(null).includes("đang giữ"));
});
