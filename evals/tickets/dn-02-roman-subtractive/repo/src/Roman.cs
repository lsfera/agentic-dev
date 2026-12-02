namespace Fixture;

public static class Roman
{
    private static readonly Dictionary<char, int> Values = new()
    {
        ['I'] = 1, ['V'] = 5, ['X'] = 10, ['L'] = 50, ['C'] = 100, ['D'] = 500, ['M'] = 1000,
    };

    public static int Parse(string numeral)
    {
        if (string.IsNullOrEmpty(numeral))
            throw new ArgumentException("empty numeral", nameof(numeral));

        var total = 0;
        foreach (var ch in numeral.ToUpperInvariant())
        {
            if (!Values.TryGetValue(ch, out var v))
                throw new ArgumentException($"invalid numeral: {numeral}", nameof(numeral));
            total += v;
        }
        return total;
    }
}
