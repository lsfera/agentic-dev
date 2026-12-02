using Fixture;
using Xunit;

namespace Tests;

public class WordWrapTests
{
    [Fact]
    public void WrapsAtWordBoundaries()
    {
        Assert.Equal(new[] { "the quick", "brown fox" }, WordWrap.Wrap("the quick brown fox", 10));
    }

    [Fact]
    public void SingleWord()
    {
        Assert.Equal(new[] { "hello" }, WordWrap.Wrap("hello", 10));
    }
}
