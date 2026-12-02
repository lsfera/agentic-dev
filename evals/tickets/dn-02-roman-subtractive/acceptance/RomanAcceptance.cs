using Fixture;
using Xunit;

namespace Tests;

public class RomanAcceptance
{
    [Theory]
    [InlineData("IV", 4)]
    [InlineData("IX", 9)]
    [InlineData("XL", 40)]
    [InlineData("XC", 90)]
    [InlineData("CD", 400)]
    [InlineData("CM", 900)]
    [InlineData("MCMXCIV", 1994)]
    [InlineData("MMXXIV", 2024)]
    [InlineData("XLII", 42)]
    [InlineData("CDXLIV", 444)]
    public void SubtractiveNumeralsParse(string numeral, int expected) =>
        Assert.Equal(expected, Roman.Parse(numeral));

    [Fact]
    public void ParsingIsCaseInsensitive()
    {
        Assert.Equal(1994, Roman.Parse("mcmxciv"));
        Assert.Equal(4, Roman.Parse("iV"));
    }

    [Theory]
    [InlineData("")]
    [InlineData("ABC")]
    [InlineData("XIZ")]
    public void InvalidInputStillThrows(string bad) =>
        Assert.Throws<ArgumentException>(() => Roman.Parse(bad));

    [Fact]
    public void AdditiveNumeralsAreUnchanged()
    {
        Assert.Equal(3, Roman.Parse("III"));
        Assert.Equal(1666, Roman.Parse("MDCLXVI"));
    }
}
