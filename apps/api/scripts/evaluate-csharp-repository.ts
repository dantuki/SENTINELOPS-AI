import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { analyzeQaProject } from "../src/qa-analysis.js";
import { requestCsharpAstMetrics } from "../src/csharp-code-intelligence-client.js";
import { importPublicGithubRepository } from "../src/github-repository-import.js";

function option(name: string): string | undefined {
  return process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
}

const repositoryUrl = option("repository");
const outputDirectory = option("output");
if (!repositoryUrl || !outputDirectory) {
  throw new Error("usage: evaluate:csharp-repository -- --repository=https://github.com/owner/repository --output=<directory>");
}

const imported = await importPublicGithubRepository(repositoryUrl);
const csharpMetrics = await requestCsharpAstMetrics(imported.files);
const analysis = analyzeQaProject({
  repositoryUrl: imported.canonicalUrl,
  revision: imported.revision,
  files: imported.files,
  inventory: imported.inventory,
  csharpMetrics,
});

// This output deliberately excludes imported file bodies and evidence excerpts.
const report = {
  evaluationVersion: "csharp-repository-evaluation-v1",
  source: "github_public_rest_read_only",
  repository: {
    url: imported.canonicalUrl,
    defaultBranch: imported.defaultBranch,
    revision: imported.revision,
    inventory: imported.inventory,
    skipped: imported.skipped,
    inspectedFiles: imported.files.map(({ path, contentSha256, byteLength }) => ({ path, contentSha256, byteLength })),
  },
  analysis: {
    analysisId: analysis.analysisId,
    rulesetVersion: analysis.rulesetVersion,
    detectedStack: analysis.detectedStack,
    codeIntelligence: {
      version: analysis.codeIntelligence.version,
      summary: analysis.codeIntelligence.summary,
      manifests: analysis.codeIntelligence.manifests,
      files: analysis.codeIntelligence.analyzedFiles.map((file) => ({
        path: file.path,
        contentSha256: file.contentSha256,
        language: file.language,
        status: file.status,
        physicalLines: file.physicalLines,
        codeLines: file.codeLines,
        cyclomaticComplexity: file.cyclomaticComplexity,
        maxNesting: file.maxNesting,
        parseDiagnostics: file.parseDiagnostics,
        constructCounts: file.constructCounts,
        truncated: file.truncated,
        symbols: file.symbols,
        relations: file.relations,
      })),
    },
    findings: analysis.findings.map(({ evidence, ...finding }) => ({
      ...finding,
      evidence: {
        filePath: evidence.filePath,
        startLine: evidence.startLine,
        endLine: evidence.endLine,
        contentSha256: evidence.contentSha256,
      },
    })),
    limitations: analysis.limitations,
  },
};

const output = resolve(outputDirectory);
await mkdir(output, { recursive: true });
await writeFile(resolve(output, "csharp-repository-evaluation.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
const markdown = [
  "# C# Repository Evaluation",
  "",
  `- Repository: ${report.repository.url}`,
  `- Revision: \`${report.repository.revision}\``,
  `- Inspected files: ${report.repository.inspectedFiles.length} of ${report.repository.inventory.discoveredFiles} inventoried`,
  `- C# files with Roslyn output: ${report.analysis.codeIntelligence.summary.languageCounts.csharp - report.analysis.codeIntelligence.summary.unavailableCsharpFileCount}`,
  `- Symbols: ${report.analysis.codeIntelligence.summary.symbolCount}; syntactic relations: ${report.analysis.codeIntelligence.summary.relationCount}`,
  `- Findings: ${report.analysis.findings.length}`,
  "",
  "This is a bounded, read-only static sample. It does not execute, build, restore, or test the repository; syntactic relations do not prove inter-file resolution or runtime behaviour.",
  "",
  "## Inspected files",
  ...report.repository.inspectedFiles.map((file) => `- \`${file.path}\` · \`${file.contentSha256.slice(0, 12)}\` · ${file.byteLength} bytes`),
  "",
  "## Findings",
  ...(report.analysis.findings.length === 0 ? ["- None in the selected sample."] : report.analysis.findings.map((finding) => `- ${finding.ruleId}: ${finding.title} (${finding.evidence.filePath}:${finding.evidence.startLine}–${finding.evidence.endLine})`)),
].join("\n");
await writeFile(resolve(output, "csharp-repository-evaluation.md"), `${markdown}\n`, "utf8");
console.log(JSON.stringify({ repository: report.repository.url, revision: report.repository.revision, summary: report.analysis.codeIntelligence.summary, findingCount: report.analysis.findings.length }));
