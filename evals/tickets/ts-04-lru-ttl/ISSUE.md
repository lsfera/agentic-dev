# LruCache should support per-entry TTL

`LruCache` evicts the least recently used entry, but entries never expire. Add a TTL.

```ts
const cache = new LruCache<string>(100, { now: () => clock });
cache.set("a", "x", 1000);   // expires 1000 ms after it is set
cache.set("b", "y");         // no TTL: never expires
```

- `constructor(max, opts?: { now?: () => number })`: `now` returns milliseconds and
  defaults to `Date.now`. It exists so tests can control time.
- `set(key, value, ttlMs?)`: an entry with `ttlMs` expires `ttlMs` after it was set. Without
  `ttlMs` (or with `0`) it never expires. Setting an existing key again resets its TTL (or
  clears it if none is given).
- An entry is expired when `now() >= setTime + ttlMs`. `get` on an expired entry returns
  `undefined` and removes it.
- `size` counts only live entries.
- `get` still refreshes recency, and LRU eviction still happens when over capacity.
