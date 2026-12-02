# Roman.Parse does not understand subtractive numerals like IV or CM

`Roman.Parse` adds up the value of every letter, so `"IV"` parses as 6 instead of 4.

```csharp
Roman.Parse("IV");       // 6, should be 4
Roman.Parse("MCMXCIV");  // 3206, should be 1994
```

Support subtractive notation: a letter with a smaller value written before a larger one is
subtracted (`IV`=4, `IX`=9, `XL`=40, `XC`=90, `CD`=400, `CM`=900). Parsing is
case-insensitive, as it is today. Invalid characters and empty input still throw
`ArgumentException`. Strict validation of malformed numerals (such as `IIII` or `VX`) is out
of scope.
