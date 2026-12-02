using Fixture;
using Xunit;

namespace Tests;

public class DateRangeTests
{
    [Fact]
    public void DaysAreInclusive()
    {
        Assert.Equal(10, new DateRange(new DateOnly(2026, 1, 1), new DateOnly(2026, 1, 10)).Days);
    }

    [Fact]
    public void ContainsBothEnds()
    {
        var r = new DateRange(new DateOnly(2026, 1, 1), new DateOnly(2026, 1, 10));
        Assert.True(r.Contains(new DateOnly(2026, 1, 1)));
        Assert.True(r.Contains(new DateOnly(2026, 1, 10)));
        Assert.False(r.Contains(new DateOnly(2026, 1, 11)));
    }
}
