import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupe } from "../src/dedupe.ts";

test("removes exact duplicates, keeping order", () => {
  assert.deepEqual(dedupe(["a", "b", "a", "c", "b"]), ["a", "b", "c"]);
});

test("empty input", () => {
  assert.deepEqual(dedupe([]), []);
});
