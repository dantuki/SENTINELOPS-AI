using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace SentinelOps.CSharpAnalyzer;

public sealed record AnalyzerRequest(List<AnalyzerInputFile>? Files);

public sealed record AnalyzerInputFile(string? Path, string? Content, string? ContentSha256, int? ByteLength);

public sealed record AnalyzerResponse(string Version, List<CSharpFileMetrics> Files, List<string> Limitations);

public sealed record CSharpFileMetrics(
    string Path,
    string ContentSha256,
    string Language,
    string Status,
    int PhysicalLines,
    int? CodeLines,
    int? CyclomaticComplexity,
    int? MaxNesting,
    MetricPrecision MetricPrecision,
    int ParseDiagnostics,
    CSharpConstructCounts ConstructCounts,
    List<SymbolFact> Symbols,
    List<RelationFact> Relations,
    bool Truncated,
    string? UnavailableReason = null);

public sealed record MetricPrecision(
    string PhysicalLines,
    string CodeLines,
    string CyclomaticComplexity,
    string MaxNesting);

public sealed record CSharpConstructCounts(
    [property: JsonPropertyName("if")] int If,
    [property: JsonPropertyName("else")] int Else,
    [property: JsonPropertyName("switch")] int Switch,
    int SwitchExpression,
    [property: JsonPropertyName("for")] int For,
    int Foreach,
    int While,
    [property: JsonPropertyName("do")] int Do,
    [property: JsonPropertyName("try")] int Try,
    [property: JsonPropertyName("catch")] int Catch,
    [property: JsonPropertyName("finally")] int Finally,
    [property: JsonPropertyName("using")] int Using,
    int Await,
    int Return,
    int Throw,
    int BooleanCondition,
    int Conditional);

public sealed record SymbolFact(
    string Id,
    string Name,
    string QualifiedName,
    string Kind,
    bool Exported,
    int StartLine,
    int EndLine,
    int? ParameterCount,
    int? CyclomaticComplexity,
    string? Accessibility,
    List<string> Modifiers,
    bool IsAsync,
    int GenericParameterCount,
    List<string> Attributes);

public sealed record RelationFact(
    string Kind,
    string From,
    string To,
    int StartLine,
    bool Resolved,
    string Resolution,
    CallSafetyFact? CallSafety = null);

public sealed record CallSafetyFact(bool ShellTrue, bool CommandIsConstant);

public static class Analyzer
{
    public const string Version = "csharp-roslyn-v1";
    public const int MaxFiles = 64;
    public const int MaxFileBytes = 128 * 1024;
    public const int MaxTotalBytes = 1024 * 1024;
    private const int MaxSymbolsPerFile = 256;
    private const int MaxRelationsPerFile = 512;
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = false,
    };

    public static AnalyzerResponse Analyze(AnalyzerRequest? request, CancellationToken cancellationToken)
    {
        var limitations = new List<string>
        {
            "Roslyn analiza texto ya recibido por stdin; no abre rutas, no carga soluciones ni ejecuta código del repositorio.",
            "Las relaciones C# son sintácticas. Sin una compilación ni resolución de referencias no prueban enlace interarchivo, flujo de datos o ejecución.",
            "La complejidad ciclomática usa base 1 más decisiones sintácticas, etiquetas case no default y operadores &&, || o ??.",
        };
        var result = new List<CSharpFileMetrics>();
        var files = request?.Files ?? [];
        if (files.Count > MaxFiles)
        {
            return new AnalyzerResponse(Version, result, [.. limitations, "La solicitud excede el máximo de archivos permitido."]);
        }

        var totalBytes = 0;
        foreach (var file in files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!IsSafeInput(file, out var content, out var error))
            {
                result.Add(Unavailable(file, error));
                continue;
            }
            var byteLength = Encoding.UTF8.GetByteCount(content);
            totalBytes += byteLength;
            if (totalBytes > MaxTotalBytes)
            {
                result.Add(Unavailable(file, "El total de bytes de la solicitud excede el límite."));
                continue;
            }
            result.Add(AnalyzeFile(file.Path!, content, file.ContentSha256!, cancellationToken));
        }
        return new AnalyzerResponse(Version, result, limitations);
    }

    public static async Task<int> Main(string[] args)
    {
        try
        {
            var input = await Console.In.ReadToEndAsync();
            if (Encoding.UTF8.GetByteCount(input) > MaxTotalBytes * 2)
            {
                await WriteAsync(new AnalyzerResponse(Version, [], ["El JSON de entrada excede el límite permitido."]));
                return 2;
            }
            var request = JsonSerializer.Deserialize<AnalyzerRequest>(input, JsonOptions);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(4));
            await WriteAsync(Analyze(request, timeout.Token));
            return 0;
        }
        catch (OperationCanceledException)
        {
            await WriteAsync(new AnalyzerResponse(Version, [], ["El parser superó el tiempo máximo permitido."]));
            return 3;
        }
        catch (JsonException)
        {
            await WriteAsync(new AnalyzerResponse(Version, [], ["La solicitud JSON no es válida."]));
            return 2;
        }
        catch
        {
            // Deliberately do not disclose paths, input content, or stack traces.
            await WriteAsync(new AnalyzerResponse(Version, [], ["El analizador no pudo procesar la solicitud de forma segura."]));
            return 1;
        }
    }

    private static async Task WriteAsync(AnalyzerResponse response)
    {
        await Console.Out.WriteAsync(JsonSerializer.Serialize(response, JsonOptions));
    }

    private static bool IsSafeInput(AnalyzerInputFile file, out string content, out string error)
    {
        content = file.Content ?? string.Empty;
        error = "";
        if (string.IsNullOrWhiteSpace(file.Path) || file.Path.Length > 512 ||
            file.Path.StartsWith('/') || file.Path.Contains('\\') ||
            file.Path.Split('/').Any(segment => segment is "" or "." or ".."))
        {
            error = "La ruta lógica no es válida.";
            return false;
        }
        if (!file.Path.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
        {
            error = "El archivo no tiene extensión C# admitida.";
            return false;
        }
        var byteLength = Encoding.UTF8.GetByteCount(content);
        // Hash equality validates the canonical UTF-8 text. The source transport may
        // normalize a BOM before it reaches us, so the advisory byte count is used
        // only as an additional upper bound rather than an equality precondition.
        if (byteLength > MaxFileBytes || file.ByteLength is < 0 || file.ByteLength > MaxFileBytes)
        {
            error = "El tamaño de archivo no es válido o supera el límite.";
            return false;
        }
        // The Node caller owns content identity and verifies it again when joining
        // results. Do not recompute here: JSON transports can canonicalize Unicode
        // replacement characters differently from the WHATWG decoder used upstream.
        // This isolated parser still requires a syntactically valid opaque hash and
        // only ever echoes it; it never uses the value as a path or instruction.
        if (string.IsNullOrWhiteSpace(file.ContentSha256) || file.ContentSha256.Length != 64 ||
            !file.ContentSha256.All(character => char.IsAsciiHexDigit(character)))
        {
            error = "El hash de identidad no tiene el formato SHA-256 esperado.";
            return false;
        }
        return true;
    }

    private static CSharpFileMetrics Unavailable(AnalyzerInputFile file, string reason) => new(
        file.Path ?? "<invalid>", file.ContentSha256 ?? "", "csharp", "unavailable", 0, null, null, null,
        UnknownPrecision(), 0, EmptyCounts(), [], [], false, reason);

    private static CSharpFileMetrics AnalyzeFile(string path, string content, string contentSha256, CancellationToken cancellationToken)
    {
        var parseOptions = CSharpParseOptions.Default.WithLanguageVersion(LanguageVersion.Latest).WithDocumentationMode(DocumentationMode.Parse);
        var tree = CSharpSyntaxTree.ParseText(content, parseOptions, path, Encoding.UTF8, cancellationToken);
        var root = tree.GetRoot(cancellationToken);
        var diagnostics = tree.GetDiagnostics(cancellationToken).Count(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error);
        var visitor = new StructuralVisitor(path, contentSha256, root, cancellationToken);
        visitor.Visit(root);
        var status = diagnostics > 0 ? "syntax_error" : "parsed";
        return new CSharpFileMetrics(
            path,
            contentSha256,
            "csharp",
            status,
            content.Length == 0 ? 0 : content.Split(["\r\n", "\n"], StringSplitOptions.None).Length,
            CountCodeLines(root),
            visitor.FileComplexity(),
            visitor.MaxNesting,
            ExactPrecision(),
            diagnostics,
            visitor.Counts(),
            visitor.Symbols,
            visitor.Relations,
            visitor.Truncated);
    }

    private static int CountCodeLines(SyntaxNode root) => root.DescendantTokens(descendIntoTrivia: false)
        .Where(token => !token.IsKind(SyntaxKind.EndOfFileToken))
        .Select(token => token.GetLocation().GetLineSpan().StartLinePosition.Line)
        .Distinct()
        .Count();

    private static MetricPrecision ExactPrecision() => new("exact_under_model", "exact_under_model", "exact_under_model", "exact_under_model");
    private static MetricPrecision UnknownPrecision() => new("exact_under_model", "unknown", "unknown", "unknown");
    private static CSharpConstructCounts EmptyCounts() => new(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

    private sealed class StructuralVisitor : CSharpSyntaxWalker
    {
        private readonly string _path;
        private readonly string _hash;
        private readonly SyntaxNode _root;
        private readonly CancellationToken _cancellationToken;
        private int _if;
        private int _else;
        private int _switch;
        private int _switchExpression;
        private int _for;
        private int _foreach;
        private int _while;
        private int _do;
        private int _try;
        private int _catch;
        private int _finally;
        private int _using;
        private int _await;
        private int _return;
        private int _throw;
        private int _booleanCondition;
        private int _conditional;
        private int _nesting;
        public int MaxNesting { get; private set; }
        public bool Truncated { get; private set; }
        public List<SymbolFact> Symbols { get; } = [];
        public List<RelationFact> Relations { get; } = [];

        public StructuralVisitor(string path, string hash, SyntaxNode root, CancellationToken cancellationToken) : base(SyntaxWalkerDepth.Node)
        {
            _path = path;
            _hash = hash;
            _root = root;
            _cancellationToken = cancellationToken;
        }

        public override void Visit(SyntaxNode? node)
        {
            _cancellationToken.ThrowIfCancellationRequested();
            base.Visit(node);
        }

        public override void VisitNamespaceDeclaration(NamespaceDeclarationSyntax node)
        {
            AddSymbol(node, node.Name.ToString(), "namespace", null, null, false, 0, []);
            base.VisitNamespaceDeclaration(node);
        }

        public override void VisitFileScopedNamespaceDeclaration(FileScopedNamespaceDeclarationSyntax node)
        {
            AddSymbol(node, node.Name.ToString(), "namespace", null, null, false, 0, []);
            base.VisitFileScopedNamespaceDeclaration(node);
        }

        public override void VisitClassDeclaration(ClassDeclarationSyntax node) => VisitType(node, "class", base.VisitClassDeclaration);
        public override void VisitRecordDeclaration(RecordDeclarationSyntax node) => VisitType(node, "record", base.VisitRecordDeclaration);
        public override void VisitStructDeclaration(StructDeclarationSyntax node) => VisitType(node, "struct", base.VisitStructDeclaration);
        public override void VisitInterfaceDeclaration(InterfaceDeclarationSyntax node) => VisitType(node, "interface", base.VisitInterfaceDeclaration);
        public override void VisitEnumDeclaration(EnumDeclarationSyntax node) => VisitType(node, "enum", base.VisitEnumDeclaration);

        public override void VisitDelegateDeclaration(DelegateDeclarationSyntax node)
        {
            AddSymbol(node, node.Identifier.ValueText, "delegate", node.ParameterList.Parameters.Count, null, false, node.TypeParameterList?.Parameters.Count ?? 0, AttributeNames(node.AttributeLists));
            AddTypeUse(QualifiedName(node), node.ReturnType, node);
            base.VisitDelegateDeclaration(node);
        }

        private void VisitType<T>(T node, string kind, Action<T> visit) where T : BaseTypeDeclarationSyntax
        {
            AddSymbol(node, node.Identifier.ValueText, kind, null, null, false,
                node is TypeDeclarationSyntax type ? type.TypeParameterList?.Parameters.Count ?? 0 : 0,
                node is TypeDeclarationSyntax attributed ? AttributeNames(attributed.AttributeLists) : []);
            var owner = QualifiedName(node);
            if (node is TypeDeclarationSyntax declaration && declaration.BaseList is not null)
            {
                var types = declaration.BaseList.Types;
                for (var index = 0; index < types.Count; index++)
                {
                    var relationKind = kind == "interface" ? "extends" : index == 0 ? "extends" : "implements";
                    AddRelation(relationKind, owner, types[index].Type.ToString(), types[index], "partially_resolved");
                }
            }
            visit(node);
        }

        public override void VisitMethodDeclaration(MethodDeclarationSyntax node)
        {
            var owner = QualifiedName(node);
            AddSymbol(node, node.Identifier.ValueText, "method", node.ParameterList.Parameters.Count, Complexity(node),
                node.Modifiers.Any(SyntaxKind.AsyncKeyword), node.TypeParameterList?.Parameters.Count ?? 0, AttributeNames(node.AttributeLists));
            AddTypeUse(owner, node.ReturnType, node);
            foreach (var parameter in node.ParameterList.Parameters) AddTypeUse(owner, parameter.Type, parameter);
            base.VisitMethodDeclaration(node);
        }

        public override void VisitConstructorDeclaration(ConstructorDeclarationSyntax node)
        {
            var owner = QualifiedName(node);
            AddSymbol(node, node.Identifier.ValueText, "constructor", node.ParameterList.Parameters.Count, Complexity(node), false, 0, AttributeNames(node.AttributeLists));
            foreach (var parameter in node.ParameterList.Parameters) AddTypeUse(owner, parameter.Type, parameter);
            base.VisitConstructorDeclaration(node);
        }

        public override void VisitPropertyDeclaration(PropertyDeclarationSyntax node)
        {
            var owner = QualifiedName(node);
            AddSymbol(node, node.Identifier.ValueText, "property", null, null, false, 0, AttributeNames(node.AttributeLists));
            AddTypeUse(owner, node.Type, node);
            base.VisitPropertyDeclaration(node);
        }

        public override void VisitFieldDeclaration(FieldDeclarationSyntax node)
        {
            foreach (var variable in node.Declaration.Variables)
            {
                AddSymbol(variable, variable.Identifier.ValueText, "field", null, null, false, 0, AttributeNames(node.AttributeLists), node.Modifiers);
                AddTypeUse(QualifiedName(variable), node.Declaration.Type, node);
            }
            base.VisitFieldDeclaration(node);
        }

        public override void VisitEventDeclaration(EventDeclarationSyntax node)
        {
            AddSymbol(node, node.Identifier.ValueText, "event", null, null, false, 0, AttributeNames(node.AttributeLists));
            AddTypeUse(QualifiedName(node), node.Type, node);
            base.VisitEventDeclaration(node);
        }

        public override void VisitEventFieldDeclaration(EventFieldDeclarationSyntax node)
        {
            foreach (var variable in node.Declaration.Variables)
            {
                AddSymbol(variable, variable.Identifier.ValueText, "event", null, null, false, 0, AttributeNames(node.AttributeLists), node.Modifiers);
                AddTypeUse(QualifiedName(variable), node.Declaration.Type, node);
            }
            base.VisitEventFieldDeclaration(node);
        }

        public override void VisitUsingDirective(UsingDirectiveSyntax node)
        {
            AddRelation("imports", "<module>", node.Name?.ToString() ?? node.Alias?.Name.ToString() ?? "<unknown>", node, "partially_resolved");
            base.VisitUsingDirective(node);
        }

        public override void VisitInvocationExpression(InvocationExpressionSyntax node)
        {
            var target = node.Expression.ToString();
            CallSafetyFact? safety = null;
            if (string.Equals(target, "Process.Start", StringComparison.Ordinal) || target.EndsWith(".Process.Start", StringComparison.Ordinal))
            {
                safety = new CallSafetyFact(false, node.ArgumentList.Arguments.FirstOrDefault()?.Expression is LiteralExpressionSyntax { RawKind: (int)SyntaxKind.StringLiteralExpression });
            }
            AddRelation("calls", OwnerFor(node), target, node, "unresolved", safety);
            base.VisitInvocationExpression(node);
        }

        public override void VisitObjectCreationExpression(ObjectCreationExpressionSyntax node)
        {
            var typeName = node.Type.ToString();
            if (typeName.EndsWith("SqlCommand", StringComparison.Ordinal) && node.ArgumentList?.Arguments.FirstOrDefault()?.Expression is InterpolatedStringExpressionSyntax)
            {
                AddRelation("sql_interpolated", OwnerFor(node), typeName, node, "partially_resolved");
            }
            base.VisitObjectCreationExpression(node);
        }

        public override void VisitIfStatement(IfStatementSyntax node) => VisitControl(node, () => { _if++; if (node.Else is not null) _else++; }, base.VisitIfStatement);
        public override void VisitSwitchStatement(SwitchStatementSyntax node) => VisitControl(node, () => _switch++, base.VisitSwitchStatement);
        public override void VisitSwitchExpression(SwitchExpressionSyntax node) => VisitControl(node, () => _switchExpression++, base.VisitSwitchExpression);
        public override void VisitForStatement(ForStatementSyntax node) => VisitControl(node, () => _for++, base.VisitForStatement);
        public override void VisitForEachStatement(ForEachStatementSyntax node) => VisitControl(node, () => _foreach++, base.VisitForEachStatement);
        public override void VisitForEachVariableStatement(ForEachVariableStatementSyntax node) => VisitControl(node, () => _foreach++, base.VisitForEachVariableStatement);
        public override void VisitWhileStatement(WhileStatementSyntax node) => VisitControl(node, () => _while++, base.VisitWhileStatement);
        public override void VisitDoStatement(DoStatementSyntax node) => VisitControl(node, () => _do++, base.VisitDoStatement);
        public override void VisitTryStatement(TryStatementSyntax node) => VisitControl(node, () => { _try++; _catch += node.Catches.Count; if (node.Finally is not null) _finally++; }, base.VisitTryStatement);
        public override void VisitUsingStatement(UsingStatementSyntax node) => VisitControl(node, () => _using++, base.VisitUsingStatement);
        public override void VisitLocalDeclarationStatement(LocalDeclarationStatementSyntax node)
        {
            if (node.UsingKeyword != default) _using++;
            base.VisitLocalDeclarationStatement(node);
        }
        public override void VisitAwaitExpression(AwaitExpressionSyntax node) { _await++; base.VisitAwaitExpression(node); }
        public override void VisitReturnStatement(ReturnStatementSyntax node) { _return++; base.VisitReturnStatement(node); }
        public override void VisitThrowStatement(ThrowStatementSyntax node) { _throw++; base.VisitThrowStatement(node); }
        public override void VisitConditionalExpression(ConditionalExpressionSyntax node) { _conditional++; base.VisitConditionalExpression(node); }
        public override void VisitBinaryExpression(BinaryExpressionSyntax node)
        {
            if (node.IsKind(SyntaxKind.LogicalAndExpression) || node.IsKind(SyntaxKind.LogicalOrExpression) || node.IsKind(SyntaxKind.CoalesceExpression)) _booleanCondition++;
            base.VisitBinaryExpression(node);
        }

        private void VisitControl<T>(T node, Action counted, Action<T> visit) where T : SyntaxNode
        {
            counted();
            _nesting++;
            MaxNesting = Math.Max(MaxNesting, _nesting);
            visit(node);
            _nesting--;
        }

        private void AddSymbol(SyntaxNode node, string name, string kind, int? parameterCount, int? complexity, bool isAsync, int genericParameterCount, List<string> attributes, SyntaxTokenList? explicitModifiers = null)
        {
            if (Symbols.Count >= MaxSymbolsPerFile) { Truncated = true; return; }
            var lineSpan = node.GetLocation().GetLineSpan();
            var startLine = lineSpan.StartLinePosition.Line + 1;
            var modifiers = explicitModifiers ?? ModifiersFor(node);
            var accessibility = AccessibilityFor(modifiers);
            var qualifiedName = QualifiedName(node, name);
            var id = $"symbol-{ShortHash($"{_path}:{_hash}:{kind}:{qualifiedName}:{startLine}")}";
            Symbols.Add(new SymbolFact(id, name, qualifiedName, kind, false, startLine, lineSpan.EndLinePosition.Line + 1, parameterCount, complexity, accessibility, modifiers.Select(token => token.Text).ToList(), isAsync, genericParameterCount, attributes));
            AddRelation("declares", ContainingOwner(node), qualifiedName, node, "resolved");
        }

        private void AddTypeUse(string owner, TypeSyntax? type, SyntaxNode location)
        {
            if (type is not null) AddRelation("uses_type", owner, type.ToString(), location, "partially_resolved");
        }

        private void AddRelation(string kind, string from, string to, SyntaxNode node, string resolution, CallSafetyFact? callSafety = null)
        {
            if (Relations.Count >= MaxRelationsPerFile) { Truncated = true; return; }
            Relations.Add(new RelationFact(kind, from, to, node.GetLocation().GetLineSpan().StartLinePosition.Line + 1, resolution == "resolved", resolution, callSafety));
        }

        private static string OwnerFor(SyntaxNode node)
        {
            var symbol = node.AncestorsAndSelf().FirstOrDefault(candidate => candidate is MethodDeclarationSyntax or ConstructorDeclarationSyntax or BaseTypeDeclarationSyntax or DelegateDeclarationSyntax);
            return symbol is null ? "<module>" : QualifiedName(symbol);
        }

        private static string ContainingOwner(SyntaxNode node)
        {
            var container = node.Ancestors().FirstOrDefault(candidate => candidate is MethodDeclarationSyntax or ConstructorDeclarationSyntax or BaseTypeDeclarationSyntax or DelegateDeclarationSyntax);
            return container is null ? "<module>" : QualifiedName(container);
        }

        private static string QualifiedName(SyntaxNode node, string? declaredName = null)
        {
            var parts = node.Ancestors()
                .Reverse()
                .Select(AncestorName)
                .Where(part => !string.IsNullOrWhiteSpace(part))
                .Cast<string>()
                .ToList();
            var own = declaredName ?? AncestorName(node);
            if (!string.IsNullOrWhiteSpace(own)) parts.Add(own!);
            return parts.Count == 0 ? "<module>" : string.Join('.', parts);
        }

        private static string? AncestorName(SyntaxNode node) => node switch
        {
            NamespaceDeclarationSyntax value => value.Name.ToString(),
            FileScopedNamespaceDeclarationSyntax value => value.Name.ToString(),
            BaseTypeDeclarationSyntax value => value.Identifier.ValueText,
            DelegateDeclarationSyntax value => value.Identifier.ValueText,
            MethodDeclarationSyntax value => value.Identifier.ValueText,
            ConstructorDeclarationSyntax value => value.Identifier.ValueText,
            PropertyDeclarationSyntax value => value.Identifier.ValueText,
            VariableDeclaratorSyntax value => value.Identifier.ValueText,
            EventDeclarationSyntax value => value.Identifier.ValueText,
            _ => null,
        };

        private static SyntaxTokenList ModifiersFor(SyntaxNode node) => node switch
        {
            BaseTypeDeclarationSyntax value => value.Modifiers,
            DelegateDeclarationSyntax value => value.Modifiers,
            MethodDeclarationSyntax value => value.Modifiers,
            ConstructorDeclarationSyntax value => value.Modifiers,
            PropertyDeclarationSyntax value => value.Modifiers,
            EventDeclarationSyntax value => value.Modifiers,
            _ => default,
        };

        private static string? AccessibilityFor(SyntaxTokenList modifiers)
        {
            if (modifiers.Any(SyntaxKind.PublicKeyword)) return "public";
            if (modifiers.Any(SyntaxKind.PrivateKeyword) && modifiers.Any(SyntaxKind.ProtectedKeyword)) return "private_protected";
            if (modifiers.Any(SyntaxKind.ProtectedKeyword) && modifiers.Any(SyntaxKind.InternalKeyword)) return "protected_internal";
            if (modifiers.Any(SyntaxKind.ProtectedKeyword)) return "protected";
            if (modifiers.Any(SyntaxKind.InternalKeyword)) return "internal";
            if (modifiers.Any(SyntaxKind.PrivateKeyword)) return "private";
            return null;
        }

        private static List<string> AttributeNames(SyntaxList<AttributeListSyntax> lists) => lists
            .SelectMany(list => list.Attributes)
            .Select(attribute => attribute.Name.ToString())
            .Take(32)
            .ToList();

        private static int Complexity(SyntaxNode node)
        {
            var value = 1;
            foreach (var candidate in node.DescendantNodes())
            {
                if (candidate is LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax) continue;
                if (candidate is IfStatementSyntax or ForStatementSyntax or ForEachStatementSyntax or ForEachVariableStatementSyntax or WhileStatementSyntax or DoStatementSyntax or CatchClauseSyntax or ConditionalExpressionSyntax or CaseSwitchLabelSyntax or CasePatternSwitchLabelSyntax)
                {
                    value++;
                }
                else if (candidate is BinaryExpressionSyntax binary && (binary.IsKind(SyntaxKind.LogicalAndExpression) || binary.IsKind(SyntaxKind.LogicalOrExpression) || binary.IsKind(SyntaxKind.CoalesceExpression)))
                {
                    value++;
                }
            }
            return value;
        }

        public int FileComplexity() => 1 + _if + _switch + _switchExpression + _for + _foreach + _while + _do + _catch + _conditional + _booleanCondition;
        public CSharpConstructCounts Counts() => new(_if, _else, _switch, _switchExpression, _for, _foreach, _while, _do, _try, _catch, _finally, _using, _await, _return, _throw, _booleanCondition, _conditional);
    }

    private static string ShortHash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value))).ToLowerInvariant()[..20];
}
