using Fixture;
using Xunit;

namespace Tests;

public class MoneyAcceptance
{
    [Fact]
    public void LeftoverCentsGoToTheFirstShares()
    {
        Assert.Equal(new long[] { 34, 33, 33 }, Money.Allocate(100, 3));
        Assert.Equal(new long[] { 3, 2 }, Money.Allocate(5, 2));
        Assert.Equal(new long[] { 1, 0, 0 }, Money.Allocate(1, 3));
        Assert.Equal(new long[] { 2, 2, 1, 1 }, Money.Allocate(6, 4));
    }

    [Fact]
    public void SharesAlwaysAddUpAndDifferByAtMostOneCent()
    {
        for (long cents = 0; cents <= 200; cents++)
        {
            for (var parts = 1; parts <= 9; parts++)
            {
                var shares = Money.Allocate(cents, parts);
                Assert.Equal(parts, shares.Length);
                Assert.Equal(cents, shares.Sum());
                Assert.True(shares.Max() - shares.Min() <= 1, $"{cents}/{parts}");
                Assert.Equal(shares.OrderByDescending(s => s), shares); // larger shares first
            }
        }
    }

    [Fact]
    public void ExactSplitsAndZeroAreUnchanged()
    {
        Assert.Equal(new long[] { 3, 3, 3 }, Money.Allocate(9, 3));
        Assert.Equal(new long[] { 0, 0, 0, 0 }, Money.Allocate(0, 4));
        Assert.Equal(new long[] { 7 }, Money.Allocate(7, 1));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-1)]
    public void NonPositivePartsStillThrow(int parts) =>
        Assert.Throws<ArgumentOutOfRangeException>(() => Money.Allocate(100, parts));
}
