using Fixture;
using Xunit;

namespace Tests;

public class DateRangeAcceptance
{
    private static DateRange R(int fromDay, int toDay) =>
        new(new DateOnly(2026, 1, fromDay), new DateOnly(2026, 1, toDay));

    [Fact]
    public void RangesSharingABoundaryDayOverlap()
    {
        Assert.True(R(1, 10).Overlaps(R(10, 20)));
        Assert.True(R(10, 20).Overlaps(R(1, 10)));
    }

    [Fact]
    public void SingleDayRangesOverlapThemselvesAndContainingRanges()
    {
        Assert.True(R(5, 5).Overlaps(R(5, 5)));
        Assert.True(R(5, 5).Overlaps(R(1, 10)));
        Assert.True(R(1, 10).Overlaps(R(5, 5)));
    }

    [Fact]
    public void AdjacentButSeparateRangesDoNotOverlap()
    {
        Assert.False(R(1, 9).Overlaps(R(10, 20)));
        Assert.False(R(10, 20).Overlaps(R(1, 9)));
    }

    [Fact]
    public void ClearlyOverlappingAndClearlyApartStillWork()
    {
        Assert.True(R(1, 10).Overlaps(R(5, 15)));
        Assert.False(R(1, 3).Overlaps(R(20, 25)));
    }
}
