import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../src/reconnect.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);

const netError = () => new TypeError("Failed to fetch");
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

test("pauses grow 1, 2, 4, 8, 16 s then stay at 30 s", () => {
  const delays = Array.from({ length: 10 }, (_, i) => mod.reconnectDelayMs(i + 1));
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000]);
});

test("isNetworkError: lost connection yes, server answers no", () => {
  assert.equal(mod.isNetworkError(netError()), true);
  assert.equal(mod.isNetworkError(Object.assign(new Error("stalled"), { name: "IdleTimeoutError" })), true);
  assert.equal(mod.isNetworkError(new Error("anything"), false), true, "any failure while offline");
  assert.equal(mod.isNetworkError(new Error("anything"), true), false);
  for (const status of [403, 404, 429]) assert.equal(mod.isNetworkError(httpError(status), false), false);
  assert.equal(mod.isNetworkError(new DOMException("x", "AbortError")), false);
  assert.equal(mod.isNetworkError("oops"), false);
});

test("withReconnect retries network errors and reports each try", async () => {
  let calls = 0;
  const attempts = [];
  let recovered = 0;
  const result = await mod.withReconnect(
    async () => {
      calls += 1;
      if (calls < 4) throw netError();
      return "ok";
    },
    {
      wait: async () => {},
      onAttempt: (n, ms) => attempts.push([n, ms]),
      onRecovered: () => (recovered += 1),
    },
  );
  assert.equal(result, "ok");
  assert.deepEqual(attempts, [[1, 1000], [2, 2000], [3, 4000]]);
  assert.equal(recovered, 1);
});

test("withReconnect gives up after 10 reconnects with a clear message", async () => {
  let calls = 0;
  await assert.rejects(
    mod.withReconnect(async () => {
      calls += 1;
      throw netError();
    }, { wait: async () => {} }),
    (err) => err.name === "NetworkLostError" && /sau 10 lần thử/.test(err.message),
  );
  assert.equal(calls, 11, "first try + 10 reconnects");
});

test("withReconnect does not retry 403/404/429", async () => {
  for (const status of [403, 404, 429]) {
    let calls = 0;
    await assert.rejects(
      mod.withReconnect(async () => {
        calls += 1;
        throw httpError(status);
      }, { wait: async () => {} }),
      (err) => err.status === status,
    );
    assert.equal(calls, 1);
  }
});

test("withReconnect stops when the signal aborts during a pause", async () => {
  const controller = new AbortController();
  const pending = mod.withReconnect(async () => {
    throw netError();
  }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (err) => err.name === "AbortError");
});

test("waitForReconnect ends early on the online event", async () => {
  const target = new EventTarget();
  const started = Date.now();
  const pending = mod.waitForReconnect(60_000, { onlineTarget: target });
  setTimeout(() => target.dispatchEvent(new Event("online")), 20);
  await pending;
  assert.ok(Date.now() - started < 5000);
});

test("retryNow ends a pause right away", async () => {
  const started = Date.now();
  const pending = mod.waitForReconnect(60_000, { onlineTarget: new EventTarget() });
  setTimeout(() => mod.retryNow(), 20);
  await pending;
  assert.ok(Date.now() - started < 5000);
});

test("waitForReconnect resolves after the delay", async () => {
  await mod.waitForReconnect(10, { onlineTarget: new EventTarget() });
});
