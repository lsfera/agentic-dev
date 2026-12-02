import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "../src/duration.ts";

test("single units", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.equal(parseDuration("1d"), 86_400_000);
});

test("invalid input throws", () => {
  assert.throws(() => parseDuration("abc"), Error);
  assert.throws(() => parseDuration(""), Error);
});
