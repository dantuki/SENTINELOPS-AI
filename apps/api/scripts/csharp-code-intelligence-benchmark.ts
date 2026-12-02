import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { analyzeQaProject, type QaRepositoryInventory, type QaSourceFile } from "../src/qa-analysis.js";
import { requestCsharpAstMetrics } from "../src/csharp-code-intelligence-client.js";

type Size = "small" | "medium" | "large";
type Expected = { ruleId: string; path: string; selected: boolean };

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function source(path: string, content: string): QaSourceFile {
  return { path, content, contentSha256: sha256(content), byteLength: Buffer.byteLength(content, "utf8") };
}

function complexMethod(): string {
  const decisions = Array.from({ length: 10 }, (_, index) => `    if (value > ${index}) value += ${index};`);
  return ["namespace Benchmark;", "public class Complexity {", "  public int Decide(int value) {", ...decisions, "    return value;", "  }", "}"].join("\n");
}

function longMethod(): string {
  return ["namespace Benchmark;", "public class LongMethod {", "  public void Render() {", ...Array.from({ length: 82 }, (_, index) => `    var value${index} = ${index};`), "  }", "}"].join("\n");
}

function fixture(name: Size, csharpFileCount: number): { all: QaSourceFile[]; selected: QaSourceFile[]; expected: Expected[] } {
  const all: QaSourceFile[] = [
    source("Benchmark.sln", "Microsoft Visual Studio Solution File, Format Version 12.00\n"),
    source("src/Benchmark/Benchmark.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>"),
    source("src/Benchmark/Complexity.cs", complexMethod()),
    source("src/Benchmark/LongMethod.cs", longMethod()),
    source("src/Benchmark/SqlRisk.cs", "using Microsoft.Data.SqlClient; class SqlRisk { void Query(string id) { var command = new SqlCommand($\"select * from orders where id = {id}\"); } }"),
    source("src/Benchmark/ProcessRisk.cs", "using System.Diagnostics; class ProcessRisk { void Execute(string command) { Process.Start(command); } }"),
    source("src/Benchmark/Safe.cs", "using Microsoft.Data.SqlClient; class Safe { void Query(string id) { var command = new SqlCommand(\"select * from orders where id = @id\"); command.Parameters.AddWithValue(\"@id\", id); var note = \"Process.Start(command)\"; } }"),
    source("src/Benchmark/Broken.cs", "class Broken { void M( { }"),
  ];
  for (let index = 0; all.filter((file) => file.path.endsWith(".cs")).length < csharpFileCount; index += 1) {
    all.push(source(`src/Benchmark/Utility${index}.cs`, `namespace Benchmark; internal static class Utility${index} { internal static int Value(int input) => input; }`));
  }
  const hidden = source("src/Benchmark/NotSelected.cs", "class NotSelected { void Hidden(string value) { Process.Start(value); } }");
  all.push(hidden);
  const selected = all.filter((file) => file !== hidden);
  return {
    all,
    selected,
    expected: [
      { ruleId: "qa.quality.high_cyclomatic_complexity", path: "src/Benchmark/Complexity.cs", selected: true },
      { ruleId: "qa.quality.csharp_long_method", path: "src/Benchmark/LongMethod.cs", selected: true },
      { ruleId: "qa.security.csharp_sql_interpolation", path: "src/Benchmark/SqlRisk.cs", selected: true },
      { ruleId: "qa.security.csharp_process_start_nonliteral", path: "src/Benchmark/ProcessRisk.cs", selected: true },
      { ruleId: "qa.quality.syntax_error", path: "src/Benchmark/Broken.cs", selected: true },
      { ruleId: "qa.security.csharp_process_start_nonliteral", path: hidden.path, selected: false },
    ],
  };
}

function inventory(discoveredFiles: number, selectedFiles: number): QaRepositoryInventory {
  return {
    selectionStrategy: "category_priority_v1",
    discoveredFiles,
    selectedFiles,
    categories: [
      { category: "manifest", discovered: 2, selected: 2 },
      { category: "test_configuration", discovered: 0, selected: 0 },
      { category: "source", discovered: discoveredFiles - 2, selected: selectedFiles - 2 },
      { category: "test", discovered: 0, selected: 0 },
      { category: "documentation", discovered: 0, selected: 0 },
      { category: "other", discovered: 0, selected: 0 },
    ],
    testFiles: { discovered: 0, selected: 0 },
  };
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(4));
}

async function run(name: Size, fileCount: number): Promise<Record<string, unknown>> {
  const data = fixture(name, fileCount);
  const started = performance.now();
  const metrics = await requestCsharpAstMetrics(data.selected);
  const selectedCsharp = data.selected.filter((file) => file.path.endsWith(".cs"));
  if (metrics.length !== selectedCsharp.length) throw new Error(`csharp_ast_unavailable_for_${name}`);
  const report = analyzeQaProject({
    repositoryUrl: `https://benchmark.invalid/csharp-${name}`,
    revision: `csharp-${name}-v1`,
    files: data.selected,
    inventory: inventory(data.all.length, data.selected.length),
    csharpMetrics: metrics,
  });
  const expected = data.expected.filter((item) => item.selected);
  const expectedKeys = new Set(expected.map((item) => `${item.ruleId}:${item.path}`));
  const actual = report.findings.filter((finding) => finding.ruleId.startsWith("qa.quality.csharp_") || finding.ruleId === "qa.quality.high_cyclomatic_complexity" || finding.ruleId === "qa.quality.syntax_error" || finding.ruleId.startsWith("qa.security.csharp_"));
  const actualKeys = new Set(actual.map((finding) => `${finding.ruleId}:${finding.evidence.filePath}`));
  const tp = [...actualKeys].filter((key) => expectedKeys.has(key)).length;
  const fp = [...actualKeys].filter((key) => !expectedKeys.has(key)).length;
  const fn = [...expectedKeys].filter((key) => !actualKeys.has(key)).length;
  const citations = actual.reduce((totals, finding) => {
    const file = data.selected.find((candidate) => candidate.path === finding.evidence.filePath);
    if (file && file.contentSha256 === finding.evidence.contentSha256 && finding.evidence.startLine >= 1 && finding.evidence.endLine >= finding.evidence.startLine) totals.valid += 1;
    else totals.invalid += 1;
    return totals;
  }, { valid: 0, invalid: 0 });
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    name,
    detector: {
      tp, fp, fn, precision, recall,
      f1: precision === null || recall === null || precision + recall === 0 ? null : Number((2 * precision * recall / (precision + recall)).toFixed(4)),
      evaluableExpectedFindings: expected.length,
      nonEvaluableExpectedFindings: data.expected.length - expected.length,
    },
    selectionCoverage: { accessibleGroundTruthCases: expected.length, totalGroundTruthCases: data.expected.length, coverage: ratio(expected.length, data.expected.length) },
    citations,
    execution: { elapsedMs: Number((performance.now() - started).toFixed(1)), inspectedFiles: data.selected.length, csharpAstFiles: selectedCsharp.length, peakMemory: "not_measured" },
  };
}

function option(name: string): string | undefined {
  return process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
}

const directory = option("output");
if (!directory) throw new Error("usage: benchmark:csharp-code-intelligence -- --output=<directory>");
const results = [await run("small", 8), await run("medium", 40), await run("large", 200)];
const report = {
  benchmarkVersion: "csharp-roslyn-benchmark-v1",
  source: "synthetic_local_fixtures",
  generatedAt: new Date().toISOString(),
  denominatorConvention: "null when denominator is zero",
  results,
};
const output = resolve(directory);
await mkdir(output, { recursive: true });
await writeFile(resolve(output, "csharp-code-intelligence-benchmark.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
const markdown = [
  "# C# Roslyn Code Intelligence Benchmark",
  "",
  "Fixtures are local and synthetic. The analyzer never executes them. Detector quality covers selected ground-truth cases only; selection coverage counts selected cases over all defined cases.",
  "",
  "| Fixture | Inspected | TP | FP | FN | Precision | Recall | F1 | Selection coverage | Valid/invalid citations | ms |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ...results.map((result) => {
    const value = result as { name: string; detector: { tp: number; fp: number; fn: number; precision: number | null; recall: number | null; f1: number | null }; selectionCoverage: { coverage: number | null }; citations: { valid: number; invalid: number }; execution: { inspectedFiles: number; elapsedMs: number } };
    return `| ${value.name} | ${value.execution.inspectedFiles} | ${value.detector.tp} | ${value.detector.fp} | ${value.detector.fn} | ${value.detector.precision ?? "n/a"} | ${value.detector.recall ?? "n/a"} | ${value.detector.f1 ?? "n/a"} | ${value.selectionCoverage.coverage ?? "n/a"} | ${value.citations.valid}/${value.citations.invalid} | ${value.execution.elapsedMs} |`;
  }),
  "",
  "No denominator with zero is treated as a perfect score. Peak memory is not measured by this process harness.",
].join("\n");
await writeFile(resolve(output, "csharp-code-intelligence-benchmark.md"), `${markdown}\n`, "utf8");
console.log(JSON.stringify(report));
