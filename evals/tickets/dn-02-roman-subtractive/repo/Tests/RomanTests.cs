using Fixture;
using Xunit;

namespace Tests;

public class RomanTests
{
    [Theory]
    [InlineData("I", 1)]
    [InlineData("III", 3)]
    [InlineData("VIII", 8)]
    [InlineData("XXVII", 27)]
    public void ParsesAdditiveNumerals(string numeral, int expected) =>
        Assert.Equal(expected, Roman.Parse(numeral));

    [Fact]
    public void RejectsEmptyAndInvalid()
    {
        Assert.Throws<ArgumentException>(() => Roman.Parse(""));
        Assert.Throws<ArgumentException>(() => Roman.Parse("ABC"));
    }
}
