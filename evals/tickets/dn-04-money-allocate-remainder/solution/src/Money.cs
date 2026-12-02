namespace Fixture;

public static class Money
{
    public static long[] Allocate(long cents, int parts)
    {
        if (parts <= 0) throw new ArgumentOutOfRangeException(nameof(parts));
        var each = cents / parts;
        var leftover = (int)(cents % parts);
        var shares = new long[parts];
        for (var i = 0; i < parts; i++)
            shares[i] = each + (i < leftover ? 1 : 0);
        return shares;
    }
}
