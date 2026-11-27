import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/rangedFetch.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

const FILE = Uint8Array.from({ length: 25 }, (_, i) => i);

/** Fake server honouring Range like googlevideo; records the ranges asked for. */
function rangeServer({ ignoreRange = false } = {}) {
  const ranges = [];
  const fetchImpl = async (_url, init) => {
    const header = init.headers.Range;
    ranges.push(header);
    if (ignoreRange) {
      return new Response(FILE, { status: 200, headers: { "content-length": String(FILE.length) } });
    }
    const [, s, e] = header.match(/bytes=(\d+)-(\d+)/);
    const start = Number(s);
    if (start >= FILE.length) return new Response(null, { status: 416 });
    const end = Math.min(Number(e), FILE.length - 1);
    return new Response(FILE.slice(start, end + 1), {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${FILE.length}`, "content-type": "audio/webm" },
    });
  };
  return { fetchImpl, ranges };
}

const join = (parts) => Uint8Array.from(parts.flatMap((p) => [...p]));

test("downloads the whole file in Range chunks", async () => {
  const { fetchImpl, ranges } = rangeServer();
  const progress = [];
  const result = await mod.fetchInChunks("https://x", {
    fetchImpl, chunkSize: 10, idleTimeoutMs: 1000, onProgress: (p) => progress.push(p),
  });
  assert.deepEqual(ranges, ["bytes=0-9", "bytes=10-19", "bytes=20-29"]);
  assert.deepEqual(join(result.parts), FILE);
  assert.equal(result.size, 25);
  assert.equal(result.contentType, "audio/webm");
  assert.equal(progress.at(-1), 100);
});

test("falls back to a single response when Range is ignored", async () => {
  const { fetchImpl, ranges } = rangeServer({ ignoreRange: true });
  const result = await mod.fetchInChunks("https://x", { fetchImpl, chunkSize: 10, idleTimeoutMs: 1000 });
  assert.equal(ranges.length, 1);
  assert.deepEqual(join(result.parts), FILE);
});

test("reports an expired URL (403) as an error", async () => {
  const fetchImpl = async () => new Response("no", { status: 403 });
  await assert.rejects(
    mod.fetchInChunks("https://x", { fetchImpl, idleTimeoutMs: 1000 }),
    /403/,
  );
});

test("parses Content-Range totals", () => {
  assert.equal(mod.totalFromContentRange("bytes 0-9/25"), 25);
  assert.equal(mod.totalFromContentRange("bytes 0-9/*"), undefined);
  assert.equal(mod.totalFromContentRange(null), undefined);
});

/** Server whose body drops mid-chunk on the given request numbers (network error). */
function flakyServer(failOn) {
  const ranges = [];
  const fetchImpl = async (_url, init) => {
    const header = init.headers.Range;
    ranges.push(header);
    const [, s, e] = header.match(/bytes=(\d+)-(\d+)/);
    const start = Number(s);
    if (start >= FILE.length) return new Response(null, { status: 416 });
    const end = Math.min(Number(e), FILE.length - 1);
    const bytes = FILE.slice(start, end + 1);
    const fail = failOn.includes(ranges.length);
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (!fail) {
          controller.enqueue(bytes);
          controller.close();
        } else if (pulls === 1) {
          controller.enqueue(bytes.slice(0, 3)); // 3 bytes arrive...
        } else {
          controller.error(new TypeError("network error")); // ...then the line drops
        }
      },
    });
    return new Response(body, {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${FILE.length}` },
    });
  };
  return { fetchImpl, ranges };
}

// Minimal stand-in for withReconnect: retry TypeErrors up to `max` times.
const retryNetwork = (max, log = []) => async (fn) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof TypeError) || attempt >= max) throw err;
      log.push(attempt + 1);
    }
  }
};

test("a drop mid-chunk resumes from the byte offset, not from zero", async () => {
  const { fetchImpl, ranges } = flakyServer([2]); // chunk 2 fails after 3 bytes
  const log = [];
  const result = await mod.fetchInChunks("https://x", {
    fetchImpl, chunkSize: 10, idleTimeoutMs: 1000, retry: retryNetwork(10, log),
  });
  assert.deepEqual(ranges, ["bytes=0-9", "bytes=10-19", "bytes=13-22", "bytes=23-32"]);
  assert.deepEqual(join(result.parts), FILE, "re-assembled file matches byte for byte");
  assert.equal(result.size, 25);
  assert.deepEqual(log, [1]);
  assert.ok(!ranges.slice(1).includes("bytes=0-9"), "never restarts at bytes=0");
});

test("a connection that never comes back fails after the retry budget", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new TypeError("Failed to fetch");
  };
  await assert.rejects(
    mod.fetchInChunks("https://x", { fetchImpl, chunkSize: 10, idleTimeoutMs: 1000, retry: retryNetwork(10) }),
    TypeError,
  );
  assert.equal(calls, 11);
});

test("HTTP errors carry their status so they are not treated as lost connection", async () => {
  const fetchImpl = async () => new Response("no", { status: 403 });
  await assert.rejects(mod.fetchInChunks("https://x", { fetchImpl, idleTimeoutMs: 1000 }), (err) => err.status === 403);
});
