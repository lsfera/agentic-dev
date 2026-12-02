# Money.Allocate loses cents when the amount does not divide evenly

`Money.Allocate(cents, parts)` splits an amount into `parts` shares, but it drops the
remainder.

```csharp
Money.Allocate(100, 3); // [33, 33, 33] = 99 cents, one cent has vanished
```

The shares must add up to the original amount, and no two shares may differ by more than one
cent. Hand out the leftover cents one each to the **first** shares:

```csharp
Money.Allocate(100, 3); // [34, 33, 33]
Money.Allocate(5, 2);   // [3, 2]
Money.Allocate(1, 3);   // [1, 0, 0]
```

`cents` is zero or positive. `parts` of zero or less still throws
`ArgumentOutOfRangeException`. Exact splits are unchanged.
