import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  CodeIntelligenceSourceFile,
  QaCodeRelation,
  QaCodeSymbol,
  QaCsharpAstFileMetrics,
  QaCsharpConstructCounts,
  QaMetricPrecision,
} from "./code-intelligence.js";

const MAX_FILES_PER_REQUEST = 64;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface CsharpAstClientOptions {
  analyzerPath?: string;
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPrecision(value: unknown): value is QaMetricPrecision {
  return value === "exact_under_model" || value === "approximate" || value === "unknown" || value === "not_applicable";
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function parseCounts(value: unknown): QaCsharpConstructCounts | null {
  if (!isRecord(value)) return null;
  const keys = [
    "if", "else", "switch", "switchExpression", "for", "foreach", "while", "do", "try", "catch",
    "finally", "using", "await", "return", "throw", "booleanCondition", "conditional",
  ] as const;
  if (!keys.every((key) => isNonNegativeInteger(value[key]))) return null;
  const numberAt = (key: typeof keys[number]): number => value[key] as number;
  return {
    if: numberAt("if"), else: numberAt("else"), switch: numberAt("switch"), switchExpression: numberAt("switchExpression"),
    for: numberAt("for"), foreach: numberAt("foreach"), while: numberAt("while"), do: numberAt("do"), try: numberAt("try"),
    catch: numberAt("catch"), finally: numberAt("finally"), using: numberAt("using"), await: numberAt("await"),
    return: numberAt("return"), throw: numberAt("throw"), booleanCondition: numberAt("booleanCondition"), conditional: numberAt("conditional"),
  };
}

const SYMBOL_KINDS = new Set<QaCodeSymbol["kind"]>([
  "namespace", "class", "record", "struct", "interface", "enum", "method", "constructor", "property", "field", "event", "delegate",
]);
const RELATION_KINDS = new Set<QaCodeRelation["kind"]>([
  "calls", "declares", "extends", "implements", "imports", "uses_type", "sql_interpolated",
]);
const ACCESSIBILITIES = new Set<NonNullable<QaCodeSymbol["accessibility"]>>([
  "public", "private", "protected", "internal", "private_protected", "protected_internal",
]);

function parseSymbol(value: unknown): QaCodeSymbol | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string" ||
    typeof value.qualifiedName !== "string" || !SYMBOL_KINDS.has(value.kind as QaCodeSymbol["kind"]) ||
    typeof value.exported !== "boolean" || !isNonNegativeInteger(value.startLine) || !isNonNegativeInteger(value.endLine) ||
    value.startLine < 1 || value.endLine < value.startLine || !isNullableNumber(value.parameterCount) ||
    !isNullableNumber(value.cyclomaticComplexity) || typeof value.isAsync !== "boolean" ||
    !isNonNegativeInteger(value.genericParameterCount) || !Array.isArray(value.modifiers) || !Array.isArray(value.attributes) ||
    !value.modifiers.every((item) => typeof item === "string") || !value.attributes.every((item) => typeof item === "string")) return null;
  if (value.accessibility !== null && value.accessibility !== undefined && !ACCESSIBILITIES.has(value.accessibility as NonNullable<QaCodeSymbol["accessibility"]>)) return null;
  return {
    id: value.id.slice(0, 128),
    name: value.name.slice(0, 256),
    qualifiedName: value.qualifiedName.slice(0, 512),
    kind: value.kind as QaCodeSymbol["kind"],
    exported: value.exported,
    startLine: value.startLine,
    endLine: value.endLine,
    parameterCount: value.parameterCount,
    cyclomaticComplexity: value.cyclomaticComplexity,
    ...(typeof value.accessibility === "string" ? { accessibility: value.accessibility as QaCodeSymbol["accessibility"] } : {}),
    modifiers: value.modifiers.slice(0, 32),
    isAsync: value.isAsync,
    genericParameterCount: value.genericParameterCount,
    attributes: value.attributes.slice(0, 32),
  };
}

function parseRelation(value: unknown): QaCodeRelation | null {
  if (!isRecord(value) || !RELATION_KINDS.has(value.kind as QaCodeRelation["kind"]) ||
    typeof value.from !== "string" || typeof value.to !== "string" || !isNonNegativeInteger(value.startLine) || value.startLine < 1 ||
    typeof value.resolved !== "boolean" || !["resolved", "partially_resolved", "unresolved"].includes(String(value.resolution)) ||
    value.resolved !== (value.resolution === "resolved")) return null;
  let callSafety: QaCodeRelation["callSafety"];
  if ("callSafety" in value && value.callSafety !== null) {
    if (!isRecord(value.callSafety) || typeof value.callSafety.shellTrue !== "boolean" || typeof value.callSafety.commandIsConstant !== "boolean") return null;
    callSafety = { shellTrue: value.callSafety.shellTrue, commandIsConstant: value.callSafety.commandIsConstant };
  }
  return {
    kind: value.kind as QaCodeRelation["kind"],
    from: value.from.slice(0, 512),
    to: value.to.slice(0, 512),
    startLine: value.startLine,
    resolved: value.resolved,
    resolution: value.resolution as QaCodeRelation["resolution"],
    ...(callSafety ? { callSafety } : {}),
  };
}

function parseFile(value: unknown): QaCsharpAstFileMetrics | null {
  if (!isRecord(value) || value.language !== "csharp" || !["parsed", "syntax_error"].includes(String(value.status)) ||
    typeof value.path !== "string" || typeof value.contentSha256 !== "string" || !isNonNegativeInteger(value.physicalLines) ||
    !isNullableNumber(value.codeLines) || !isNullableNumber(value.cyclomaticComplexity) || !isNullableNumber(value.maxNesting) ||
    !isRecord(value.metricPrecision) || !isNonNegativeInteger(value.parseDiagnostics) || typeof value.truncated !== "boolean" ||
    !Array.isArray(value.symbols) || !Array.isArray(value.relations)) return null;
  const precision = value.metricPrecision;
  if (!["physicalLines", "codeLines", "cyclomaticComplexity", "maxNesting"].every((key) => isPrecision(precision[key]))) return null;
  const counts = parseCounts(value.constructCounts);
  const symbols = value.symbols.map(parseSymbol);
  const relations = value.relations.map(parseRelation);
  if (!counts || symbols.some((item) => item === null) || relations.some((item) => item === null) || symbols.length > 256 || relations.length > 512) return null;
  return {
    path: value.path,
    contentSha256: value.contentSha256,
    language: "csharp",
    status: value.status as "parsed" | "syntax_error",
    physicalLines: value.physicalLines,
    codeLines: value.codeLines,
    cyclomaticComplexity: value.cyclomaticComplexity,
    maxNesting: value.maxNesting,
    metricPrecision: {
      physicalLines: precision.physicalLines as QaMetricPrecision,
      codeLines: precision.codeLines as QaMetricPrecision,
      cyclomaticComplexity: precision.cyclomaticComplexity as QaMetricPrecision,
      maxNesting: precision.maxNesting as QaMetricPrecision,
    },
    parseDiagnostics: value.parseDiagnostics,
    constructCounts: counts,
    symbols: symbols as QaCodeSymbol[],
    relations: relations as QaCodeRelation[],
    truncated: value.truncated,
  };
}

function batches(files: readonly CodeIntelligenceSourceFile[]): CodeIntelligenceSourceFile[][] {
  const result: CodeIntelligenceSourceFile[][] = [];
  let batch: CodeIntelligenceSourceFile[] = [];
  let bytes = 0;
  for (const file of files) {
    if (file.byteLength > MAX_FILE_BYTES) continue;
    if (batch.length >= MAX_FILES_PER_REQUEST || bytes + file.byteLength > MAX_TOTAL_BYTES) {
      if (batch.length > 0) result.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.byteLength;
  }
  if (batch.length > 0) result.push(batch);
  return result;
}

function defaultAnalyzerPath(): string {
  return resolve(fileURLToPath(new URL("../../..", import.meta.url)), "services", "csharp-code-intelligence", "bin", "Release", "net8.0", "SentinelOps.CSharpAnalyzer.dll");
}

async function invokeAnalyzer(path: string, files: readonly CodeIntelligenceSourceFile[], timeoutMs: number): Promise<QaCsharpAstFileMetrics[]> {
  if (!existsSync(path) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return [];
  return new Promise((resolveMetrics) => {
    const child = spawn("dotnet", [path], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell: false });
    let stdout = "";
    let settled = false;
    const finish = (metrics: QaCsharpAstFileMetrics[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveMetrics(metrics);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish([]);
    }, timeoutMs);
    child.once("error", () => finish([]));
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout, "utf8") > MAX_RESPONSE_BYTES) {
        child.kill();
        finish([]);
      }
    });
    child.once("close", (code) => {
      if (code !== 0) return finish([]);
      try {
        const payload: unknown = JSON.parse(stdout);
        if (!isRecord(payload) || payload.version !== "csharp-roslyn-v1" || !Array.isArray(payload.files)) return finish([]);
        const requested = new Map(files.map((file) => [file.path, file.contentSha256]));
        const parsed = payload.files.map(parseFile).filter((file): file is QaCsharpAstFileMetrics => file !== null);
        finish(parsed.filter((file) => requested.get(file.path) === file.contentSha256));
      } catch {
        finish([]);
      }
    });
    child.stdin.end(JSON.stringify({ files }));
  });
}

/**
 * Calls a fixed local Roslyn assembly through a bounded stdin/stdout protocol.
 * Repository paths are data in JSON and are never used as process arguments.
 */
export async function requestCsharpAstMetrics(
  files: readonly CodeIntelligenceSourceFile[],
  options: CsharpAstClientOptions = {},
): Promise<QaCsharpAstFileMetrics[]> {
  const csharpFiles = files.filter((file) => /\.cs$/iu.test(file.path));
  if (csharpFiles.length === 0) return [];
  const analyzerPath = options.analyzerPath ?? process.env.CSHARP_ANALYZER_PATH ?? defaultAnalyzerPath();
  if (!resolve(analyzerPath).endsWith("SentinelOps.CSharpAnalyzer.dll")) return [];
  const output: QaCsharpAstFileMetrics[] = [];
  for (const batch of batches(csharpFiles)) {
    output.push(...await invokeAnalyzer(resolve(analyzerPath), batch, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  }
  return output;
}
