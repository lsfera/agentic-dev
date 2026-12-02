# CsvLine.Parse should support quoted fields

`CsvLine.Parse(line)` splits on every comma, so a quoted field that contains a comma is torn
apart.

```csharp
CsvLine.Parse("a,\"b,c\",d"); // got ["a", "\"b", "c\"", "d"], want ["a", "b,c", "d"]
```

Support double-quoted fields:

- A field wrapped in double quotes may contain commas, and the quotes are not part of the value.
- Inside a quoted field, two double quotes (`""`) mean one literal double quote:
  `"say ""hi""",x` gives `[say "hi", x]`.
- A quote only opens a quoted field at the very start of a field. A quote in the middle of an
  unquoted field is literal: `ab"c,d` gives `[ab"c, d]`.
- Unquoted fields are returned as they are (no trimming). Empty fields are kept: `a,,c` gives
  three fields, and `a,` gives `["a", ""]`. The empty line gives `[""]`.
- An opening quote that is never closed throws `FormatException`.
