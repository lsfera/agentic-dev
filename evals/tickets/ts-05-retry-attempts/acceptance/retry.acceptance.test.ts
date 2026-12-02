import { test } from "node:test";
import assert from "node:assert/strict";
import { retry } from "../src/retry.ts";

const harness = () => {
  const sleeps: number[] = [];
  return { sleeps, sleep: async (ms: number) => { sleeps.push(ms); } };
};

test("retries: 2 allows three calls and sleeps only between them", async () => {
  const h = harness();
  let calls = 0;
  const fn = async () => { calls++; throw new Error(`fail ${calls}`); };
  await assert.rejects(retry(fn, { retries: 2, delayMs: 100, sleep: h.sleep }), /fail 3/);
  assert.equal(calls, 3);
  assert.deepEqual(h.sleeps, [100, 100]);
});

test("succeeds on the last allowed attempt", async () => {
  const h = harness();
  let calls = 0;
  const fn = async () => { calls++; if (calls < 3) throw new Error("no"); return "ok"; };
  assert.equal(await retry(fn, { retries: 2, delayMs: 5, sleep: h.sleep }), "ok");
  assert.equal(calls, 3);
  assert.deepEqual(h.sleeps, [5, 5]);
});

test("retries: 0 is a single attempt with no sleep", async () => {
  const h = harness();
  let calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error("x"); }, { retries: 0, delayMs: 50, sleep: h.sleep }), /x/);
  assert.equal(calls, 1);
  assert.deepEqual(h.sleeps, []);
});

test("first-try success never sleeps", async () => {
  const h = harness();
  assert.equal(await retry(async () => 42, { retries: 5, delayMs: 10, sleep: h.sleep }), 42);
  assert.deepEqual(h.sleeps, []);
});
