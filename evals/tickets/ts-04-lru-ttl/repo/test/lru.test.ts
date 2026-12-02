import { test } from "node:test";
import assert from "node:assert/strict";
import { LruCache } from "../src/lru.ts";

test("get and set", () => {
  const c = new LruCache<number>(2);
  c.set("a", 1);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("missing"), undefined);
});

test("evicts the least recently used entry", () => {
  const c = new LruCache<number>(2);
  c.set("a", 1);
  c.set("b", 2);
  c.get("a");
  c.set("c", 3);
  assert.equal(c.get("b"), undefined);
  assert.equal(c.size, 2);
});
