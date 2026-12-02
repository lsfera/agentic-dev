using Fixture;
using Xunit;

namespace Tests;

public class WordWrapAcceptance
{
    [Fact]
    public void ALineMayBeExactlyWidthCharacters()
    {
        Assert.Equal(new[] { "aaa bbb", "ccc" }, WordWrap.Wrap("aaa bbb ccc", 7));
        Assert.Equal(new[] { "aaaa bbbb" }, WordWrap.Wrap("aaaa bbbb", 9));
        Assert.Equal(new[] { "one two", "three", "four five" }, WordWrap.Wrap("one two three four five", 9));
    }

    [Fact]
    public void WholeTextFitsOnOneLineWhenItIsExactlyWidth()
    {
        Assert.Equal(new[] { "aaa bbb ccc" }, WordWrap.Wrap("aaa bbb ccc", 11));
    }

    [Fact]
    public void TooLongWordsStayWholeOnTheirOwnLine()
    {
        Assert.Equal(new[] { "supercalifragilistic", "is" }, WordWrap.Wrap("supercalifragilistic is", 5));
    }

    [Fact]
    public void EmptyAndWhitespaceGiveNoLines()
    {
        Assert.Empty(WordWrap.Wrap("", 10));
        Assert.Empty(WordWrap.Wrap("   ", 10));
    }

    [Fact]
    public void ExtraSpacesAreCollapsed()
    {
        Assert.Equal(new[] { "a b", "c" }, WordWrap.Wrap("a   b    c", 3));
    }
}
