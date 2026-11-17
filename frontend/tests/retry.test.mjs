import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/retry.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const retry = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

test("transient failures are retried", () => {
  assert.equal(retry.isRetryable(undefined), true); // timeout / network / stream error
  assert.equal(retry.isRetryable(502), true);
  assert.equal(retry.isRetryable(503), true);
  assert.equal(retry.isRetryable(408), true);
  assert.equal(retry.isRetryable(429), true);
});

test("client errors are not retried", () => {
  assert.equal(retry.isRetryable(400), false); // not a YouTube URL
  assert.equal(retry.isRetryable(404), false); // format / playlist not found
  assert.equal(retry.isRetryable(422), false);
});

test("backoff grows and is capped", () => {
  assert.deepEqual([1, 2, 3, 4].map(retry.retryDelayMs), [5000, 15000, 30000, 30000]);
  assert.equal(retry.MAX_JOB_ATTEMPTS, 3);
});
