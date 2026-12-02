# retry({ retries: N }) makes N attempts instead of 1 + N, and sleeps after the last failure

`retry(fn, { retries, delayMs, sleep })` calls `fn` until it succeeds. Two bugs:

1. `retries: 2` should mean the first attempt plus up to 2 retries, so up to **3** calls.
   Today it makes only 2.
2. It sleeps `delayMs` after the final failed attempt, just before giving up. It should only
   sleep *between* attempts.

```ts
await retry(fn, { retries: 2, delayMs: 100, sleep }); // fn always fails
// want: fn called 3 times, sleep called 2 times, rejects with fn's last error
```

`retries: 0` means a single attempt with no sleep. If an attempt succeeds, return its value
immediately without sleeping. When every attempt fails, reject with the **last** error.
