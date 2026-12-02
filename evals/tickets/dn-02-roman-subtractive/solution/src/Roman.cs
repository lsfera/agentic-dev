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

        var upper = numeral.ToUpperInvariant();
        var total = 0;
        for (var i = 0; i < upper.Length; i++)
        {
            if (!Values.TryGetValue(upper[i], out var v))
                throw new ArgumentException($"invalid numeral: {numeral}", nameof(numeral));
            var next = i + 1 < upper.Length && Values.TryGetValue(upper[i + 1], out var n) ? n : 0;
            total += v < next ? -v : v;
        }
        return total;
    }
}
