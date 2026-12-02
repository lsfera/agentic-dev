using Fixture;
using Xunit;

namespace Tests;

public class CsvLineTests
{
    [Fact]
    public void SplitsPlainFields()
    {
        Assert.Equal(new[] { "a", "b", "c" }, CsvLine.Parse("a,b,c"));
    }

    [Fact]
    public void SingleField()
    {
        Assert.Equal(new[] { "hello" }, CsvLine.Parse("hello"));
    }
}
