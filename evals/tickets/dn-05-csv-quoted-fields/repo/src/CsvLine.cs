namespace Fixture;

public static class CsvLine
{
    public static List<string> Parse(string line) => line.Split(',').ToList();
}
