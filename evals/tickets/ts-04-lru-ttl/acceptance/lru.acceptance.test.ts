import { test } from "node:test";
import assert from "node:assert/strict";
import { LruCache } from "../src/lru.ts";

const clockCache = <V>(max: number) => {
  const clock = { t: 1_000_000 };
  return { clock, cache: new LruCache<V>(max, { now: () => clock.t }) };
};

test("an entry expires ttlMs after it is set", () => {
  const { clock, cache } = clockCache<string>(10);
  cache.set("a", "x", 1000);
  clock.t += 999;
  assert.equal(cache.get("a"), "x");
  clock.t += 1;
  assert.equal(cache.get("a"), undefined);
});

test("entries without a ttl never expire, and ttl 0 means none", () => {
  const { clock, cache } = clockCache<string>(10);
  cache.set("a", "x");
  cache.set("b", "y", 0);
  clock.t += 10 ** 12;
  assert.equal(cache.get("a"), "x");
  assert.equal(cache.get("b"), "y");
});

test("size counts only live entries, and expired entries are removed", () => {
  const { clock, cache } = clockCache<number>(10);
  cache.set("a", 1, 100);
  cache.set("b", 2, 200);
  cache.set("c", 3);
  assert.equal(cache.size, 3);
  clock.t += 150;
  assert.equal(cache.size, 2);
  clock.t += 100;
  assert.equal(cache.size, 1);
});

test("setting a key again resets or clears its ttl", () => {
  const { clock, cache } = clockCache<string>(10);
  cache.set("a", "x", 100);
  clock.t += 90;
  cache.set("a", "y", 100);
  clock.t += 90;
  assert.equal(cache.get("a"), "y");
  cache.set("a", "z", 100);
  cache.set("a", "w");
  clock.t += 10 ** 9;
  assert.equal(cache.get("a"), "w");
});

test("LRU eviction and recency still work with a ttl in play", () => {
  const { cache } = clockCache<number>(2);
  cache.set("a", 1, 1000);
  cache.set("b", 2);
  assert.equal(cache.get("a"), 1);   // a is now most recent
  cache.set("c", 3);                 // evicts b
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
});

test("the default clock is Date.now", () => {
  const cache = new LruCache<string>(2);
  cache.set("a", "x", 60_000);
  assert.equal(cache.get("a"), "x");
});
