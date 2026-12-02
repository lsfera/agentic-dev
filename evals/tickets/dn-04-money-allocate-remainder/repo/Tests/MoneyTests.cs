using Fixture;
using Xunit;

namespace Tests;

public class MoneyTests
{
    [Fact]
    public void EvenSplit()
    {
        Assert.Equal(new long[] { 3, 3, 3 }, Money.Allocate(9, 3));
    }

    [Fact]
    public void NonPositivePartsThrow()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => Money.Allocate(100, 0));
    }
}
