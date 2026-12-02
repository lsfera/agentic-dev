import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "../src/duration.ts";

test("compound durations add up", () => {
  assert.equal(parseDuration("1h30m"), 5_400_000);
  assert.equal(parseDuration("1m30s"), 90_000);
  assert.equal(parseDuration("2d4h15m30s"), 2 * 86_400_000 + 4 * 3_600_000 + 15 * 60_000 + 30_000);
  assert.equal(parseDuration("1s500ms"), 1500);
  assert.equal(parseDuration("1h30m15s250ms"), 3_600_000 + 1_800_000 + 15_000 + 250);
});

test("single units still work, and ms is not minutes", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.equal(parseDuration("500ms"), 500);
  assert.equal(parseDuration("5m"), 300_000);
});

test("wrong order or repeated units are invalid", () => {
  assert.throws(() => parseDuration("30m1h"), Error);
  assert.throws(() => parseDuration("1h1h"), Error);
  assert.throws(() => parseDuration("1s1m"), Error);
});

test("malformed input throws", () => {
  for (const bad of ["", "h", "1h30", "1x", "1h 30m", " ", "-1h", "1.5h", "1h30m x"]) {
    assert.throws(() => parseDuration(bad), Error, JSON.stringify(bad));
  }
});
