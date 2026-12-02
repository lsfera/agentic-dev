# dedupe() should treat strings that differ only in case as duplicates

`dedupe(values)` removes duplicate strings but treats `"Apple"` and `"apple"` as different.

```ts
dedupe(["Apple", "apple", "APPLE", "banana", "Banana"]); // want ["Apple", "banana"]
```

Duplicates are compared ignoring case. The first occurrence wins: it keeps its own casing
and its position, and the order of the remaining values is preserved. Exact duplicates are
removed as before. `dedupe` must not modify its input.
