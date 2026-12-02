# parseDuration() should accept compound durations like "1h30m"

`parseDuration` converts a duration string to milliseconds, but only accepts a single unit
(`"90s"`, `"2h"`). Add compound durations.

```ts
parseDuration("1h30m");     // 5_400_000
parseDuration("2d4h15m30s"); // 187_530_000
parseDuration("1m30s");     // 90_000
```

Rules:

- Units are `d`, `h`, `m`, `s`, `ms`.
- Each unit may appear at most once, and units must go from largest to smallest
  (`"30m1h"` and `"1h1h"` are invalid).
- Anything invalid throws an `Error` (as it does today): empty input, a number without a
  unit (`"1h30"`), unknown units (`"1x"`), spaces between parts (`"1h 30m"`).
- Single-unit input keeps working, including `"500ms"` (that is milliseconds, not minutes).
