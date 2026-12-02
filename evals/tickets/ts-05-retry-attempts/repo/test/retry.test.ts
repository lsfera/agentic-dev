import { test } from "node:test";
import assert from "node:assert/strict";
import { retry } from "../src/retry.ts";

test("returns the value when the first attempt succeeds", async () => {
  assert.equal(await retry(async () => 7, { retries: 3, delayMs: 1, sleep: async () => {} }), 7);
});

test("rejects when every attempt fails", async () => {
  await assert.rejects(
    retry(async () => { throw new Error("boom"); }, { retries: 1, delayMs: 1, sleep: async () => {} }),
    /boom/,
  );
});
