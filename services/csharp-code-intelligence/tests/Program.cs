using System.Security.Cryptography;
using System.Text;
using SentinelOps.CSharpAnalyzer;

static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant();
static AnalyzerInputFile File(string path, string content) => new(path, content, Hash(content), Encoding.UTF8.GetByteCount(content));
static void Expect(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}

var source = """
using System.Data.SqlClient;
namespace Demo.Api;
[Obsolete]
public record OrderController<T> : BaseController, IDisposable
{
    private readonly string _name = "demo";
    public event EventHandler? Changed;
    public async Task<int> CreateAsync(string id)
    {
        if (id.Length > 0 && id != "x") { await Task.Delay(1); }
        else { for (var i = 0; i < 2; i++) { } }
        using var command = new SqlCommand($"select * from orders where id = {id}");
        Process.Start(id);
        return 1;
    }
}
""";
var safe = """
using System.Data.SqlClient;
class Safe {
  void Query(string id) { var command = new SqlCommand("select * from orders where id = @id"); command.Parameters.AddWithValue("@id", id); }
  void Docs() { var text = "Process.Start(userInput) and SqlCommand($\"bad\")"; }
}
""";
var result = Analyzer.Analyze(new AnalyzerRequest([File("src/OrderController.cs", source), File("src/Safe.cs", safe)]), CancellationToken.None);
Expect(result.Files.Count == 2, "Expected both supplied C# files.");
var first = result.Files[0];
Expect(first.Status == "parsed", "Expected valid C# to parse.");
Expect(first.Symbols.Any(symbol => symbol.Kind == "record" && symbol.Name == "OrderController"), "Expected record symbol.");
Expect(first.Symbols.Any(symbol => symbol.Kind == "method" && symbol.Name == "CreateAsync" && symbol.IsAsync && symbol.GenericParameterCount == 0), "Expected async method metadata.");
Expect(first.Symbols.Any(symbol => symbol.Kind == "event" && symbol.Name == "Changed"), "Expected event symbol.");
Expect(first.Relations.Any(relation => relation.Kind == "implements" && relation.To == "IDisposable"), "Expected declared interface relation.");
Expect(first.Relations.Any(relation => relation.Kind == "sql_interpolated"), "Expected interpolated SQL candidate.");
Expect(first.Relations.Any(relation => relation.To == "Process.Start" && relation.CallSafety?.CommandIsConstant == false), "Expected nonliteral Process.Start classification.");
Expect(first.ConstructCounts.If == 1 && first.ConstructCounts.For == 1 && first.ConstructCounts.Await == 1, "Expected control-flow counts.");
Expect(!result.Files[1].Relations.Any(relation => relation.Kind == "sql_interpolated" || relation.To == "Process.Start"), "Comments and strings must not create sensitive API relations.");
var broken = Analyzer.Analyze(new AnalyzerRequest([File("src/Broken.cs", "class Broken { void M( { }")]), CancellationToken.None);
Expect(broken.Files.Single().Status == "syntax_error", "Expected malformed source to be marked syntax_error.");
var canonical = "class Canonical {}";
var normalizedMetadata = Analyzer.Analyze(new AnalyzerRequest([new AnalyzerInputFile("src/Canonical.cs", canonical, Hash(canonical), 1)]), CancellationToken.None);
Expect(normalizedMetadata.Files.Single().Status == "parsed", "A hash-valid UTF-8 payload must not be rejected only because transport byte metadata was normalized.");
var invalidIdentity = Analyzer.Analyze(new AnalyzerRequest([new AnalyzerInputFile("src/Invalid.cs", canonical, "not-a-hash", Encoding.UTF8.GetByteCount(canonical))]), CancellationToken.None);
Expect(invalidIdentity.Files.Single().Status == "unavailable", "Expected malformed content identity to be rejected.");
Console.WriteLine("C# Roslyn fixture tests passed.");
