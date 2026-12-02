import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupe } from "../src/dedupe.ts";

test("case-only differences are duplicates; the first occurrence wins", () => {
  assert.deepEqual(dedupe(["Apple", "apple", "APPLE", "banana", "Banana"]), ["Apple", "banana"]);
  assert.deepEqual(dedupe(["a", "A"]), ["a"]);
  assert.deepEqual(dedupe(["B", "a", "b", "A"]), ["B", "a"]);
});

test("order of the survivors is preserved", () => {
  assert.deepEqual(dedupe(["z", "y", "Z", "x", "Y"]), ["z", "y", "x"]);
});

test("exact duplicates and distinct values behave as before", () => {
  assert.deepEqual(dedupe(["a", "a", "b"]), ["a", "b"]);
  assert.deepEqual(dedupe(["a", "b", "c"]), ["a", "b", "c"]);
  assert.deepEqual(dedupe([]), []);
});

test("the input is not modified", () => {
  const input = ["A", "a"];
  dedupe(input);
  assert.deepEqual(input, ["A", "a"]);
});
