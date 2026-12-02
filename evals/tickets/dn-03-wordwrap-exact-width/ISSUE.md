# WordWrap.Wrap breaks lines one character too early

`WordWrap.Wrap(text, width)` greedily packs words into lines of at most `width` characters,
but it never lets a line reach exactly `width`.

```csharp
WordWrap.Wrap("aaa bbb ccc", 7);
// got:  ["aaa", "bbb", "ccc"]
// want: ["aaa bbb", "ccc"]     ("aaa bbb" is exactly 7 characters)
```

A line may be exactly `width` characters long. Everything else stays the same: words are
separated by single spaces, a word longer than `width` goes on a line of its own (it is not
split), and empty or whitespace-only text gives no lines.
