using Fixture;
using Xunit;

namespace Tests;

public class CsvLineAcceptance
{
    [Fact]
    public void QuotedFieldsMayContainCommas() =>
        Assert.Equal(new[] { "a", "b,c", "d" }, CsvLine.Parse("a,\"b,c\",d"));

    [Fact]
    public void DoubledQuotesAreOneLiteralQuote() =>
        Assert.Equal(new[] { "say \"hi\"", "x" }, CsvLine.Parse("\"say \"\"hi\"\"\",x"));

    [Fact]
    public void QuotedEmptyAndQuoteOnlyFields()
    {
        Assert.Equal(new[] { "" }, CsvLine.Parse("\"\""));
        Assert.Equal(new[] { "", "x" }, CsvLine.Parse("\"\",x"));
        Assert.Equal(new[] { "\"", "x" }, CsvLine.Parse("\"\"\"\",x"));
    }

    [Fact]
    public void AQuoteInTheMiddleOfAnUnquotedFieldIsLiteral() =>
        Assert.Equal(new[] { "ab\"c", "d" }, CsvLine.Parse("ab\"c,d"));

    [Fact]
    public void EmptyFieldsAreKept()
    {
        Assert.Equal(new[] { "a", "", "c" }, CsvLine.Parse("a,,c"));
        Assert.Equal(new[] { "a", "" }, CsvLine.Parse("a,"));
        Assert.Equal(new[] { "" }, CsvLine.Parse(""));
        Assert.Equal(new[] { "", "" }, CsvLine.Parse(","));
    }

    [Fact]
    public void UnquotedFieldsAreNotTrimmed() =>
        Assert.Equal(new[] { " a ", "b " }, CsvLine.Parse(" a ,b "));

    [Fact]
    public void AnUnterminatedQuoteThrows()
    {
        Assert.Throws<FormatException>(() => CsvLine.Parse("\"abc"));
        Assert.Throws<FormatException>(() => CsvLine.Parse("a,\"b,c"));
    }
}
