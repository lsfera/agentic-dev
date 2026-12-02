namespace Fixture;

public static class Money
{
    public static long[] Allocate(long cents, int parts)
    {
        if (parts <= 0) throw new ArgumentOutOfRangeException(nameof(parts));
        var each = cents / parts;
        var shares = new long[parts];
        Array.Fill(shares, each);
        return shares;
    }
}
