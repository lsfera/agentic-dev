# DateRange.Overlaps ignores ranges that share a boundary day

`DateRange` is an inclusive range of days: both `Start` and `End` belong to it.
`Overlaps(other)` should be true when the two ranges share at least one day, but it
misses ranges that only touch at a boundary.

```csharp
var a = new DateRange(new DateOnly(2026, 1, 1), new DateOnly(2026, 1, 10));
var b = new DateRange(new DateOnly(2026, 1, 10), new DateOnly(2026, 1, 20));
a.Overlaps(b); // false, should be true: both contain 10 January
```

Ranges that are completely apart (including adjacent ones, such as 1-9 January and
10-20 January) still do not overlap. `Overlaps` is symmetric. Nothing else changes.
