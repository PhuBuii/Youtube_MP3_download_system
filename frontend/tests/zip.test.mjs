import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

async function loadZipModule() {
  const source = await readFile(new URL("../src/zip.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
}

const zip = await loadZipModule();

test("crc32 matches the standard check value", () => {
  assert.equal(zip.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("uniqueNames de-duplicates case-insensitively and keeps the extension", () => {
  assert.deepEqual(zip.uniqueNames(["a.mp3", "A.mp3", "b", "b"]), ["a.mp3", "A (2).mp3", "b", "b (2)"]);
});

test("buildZip writes a valid stored archive with UTF-8 names", async () => {
  const entries = [
    { name: "01 - Bài hát.mp3", data: new Blob([new Uint8Array([1, 2, 3])]) },
    { name: "02 - Song.mp3", data: new Blob(["hello"]) },
  ];
  const bytes = new Uint8Array(await (await zip.buildZip(entries)).arrayBuffer());
  const view = new DataView(bytes.buffer);

  assert.equal(view.getUint32(0, true), 0x04034b50);
  const eocd = bytes.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50);
  assert.equal(view.getUint16(eocd + 10, true), 2);

  // Walk the central directory and check each local entry's data.
  let pointer = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const found = [];
  for (let i = 0; i < 2; i += 1) {
    assert.equal(view.getUint32(pointer, true), 0x02014b50);
    const size = view.getUint32(pointer + 24, true);
    const nameLength = view.getUint16(pointer + 28, true);
    const localOffset = view.getUint32(pointer + 42, true);
    const name = decoder.decode(bytes.slice(pointer + 46, pointer + 46 + nameLength));
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true);
    const data = bytes.slice(dataStart, dataStart + size);
    assert.equal(view.getUint32(pointer + 16, true), zip.crc32(data));
    found.push([name, size]);
    pointer += 46 + nameLength;
  }
  assert.deepEqual(found, [["01 - Bài hát.mp3", 3], ["02 - Song.mp3", 5]]);
});

test("planZipParts keeps everything in one part when it fits", () => {
  assert.deepEqual(zip.planZipParts([{ name: "a.mp3", size: 10 }, { name: "b.mp3", size: 10 }], 1000), [[0, 1]]);
});

test("planZipParts splits in order so each part stays under the limit", () => {
  // each entry: 76 + 2*5 + 100 = 186 bytes; end record 22 -> 2 entries per 400-byte part
  const entries = Array.from({ length: 5 }, (_, i) => ({ name: `${i}.mp3`, size: 100 }));
  const plan = zip.planZipParts(entries, 400);
  assert.deepEqual(plan, [[0, 1], [2, 3], [4]]);
});

test("planZipParts rejects a single file too large for any ZIP", () => {
  assert.throws(() => zip.planZipParts([{ name: "huge.mp4", size: 500 }], 400), /4 GB/);
});

test("planZipParts default limit splits a 6 GB playlist into 2 parts", () => {
  const gb = 1024 ** 3;
  const plan = zip.planZipParts(Array.from({ length: 6 }, (_, i) => ({ name: `${i}.mp4`, size: gb })));
  assert.equal(plan.length, 2);
  assert.deepEqual(plan.flat(), [0, 1, 2, 3, 4, 5]);
});
