import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  answerQaQuestion,
  createOptionalLocalQaAssistantProvider,
} from "../src/qa-assistant.js";
import type { QaPersistedAnalysisRunRecord } from "../src/qa-conversation-repository.js";
import { ManagedProcess } from "./managed-process.js";

const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = resolve(apiDirectory, "..", "..");
const orchestratorDirectory = resolve(repositoryRoot, "services", "ai-orchestrator");
const pythonExecutable = resolve(
  orchestratorDirectory,
  ".venv",
  process.platform === "win32" ? "Scripts" : "bin",
  process.platform === "win32" ? "python.exe" : "python",
);
const model = "qwen3.5:4b";
const keepAliveSeconds = 600;
const outputTokenBudget = 700;
const reportDirectory = resolve(tmpdir(), "sentinelops-qa-ollama-benchmark");
const runId = randomBytes(16).toString("hex");
const reportPath = resolve(reportDirectory, `${runId}.json`);
const markdownPath = resolve(reportDirectory, `${runId}.md`);
const serviceKey = randomBytes(32).toString("base64url");

interface OllamaModelState {
  available: boolean;
  loaded: "loaded" | "not_loaded" | "unknown";
}

interface OrchestratorMetrics {
  model: string | null;
  requestMs: number | null;
  ollamaTotalMs: number | null;
  modelLoadMs: number | null;
  promptEvalMs: number | null;
  generationMs: number | null;
  promptTokens: number | null;
  generatedTokens: number | null;
  doneReason: string | null;
}

function numberOrNull(value: string | undefined): number | null {
  if (!value || !/^\d+(?:\.\d+)?$/u.test(value)) return null;
  return Number(value);
}

function extractMetrics(log: string): OrchestratorMetrics | null {
  const matches = [...log.matchAll(
    /Local chat inference completed: model=(\S+) request_ms=([\d.]+) ollama_total_ms=([^ ]+) model_load_ms=([^ ]+) prompt_eval_ms=([^ ]+) generation_ms=([^ ]+) prompt_tokens=([^ ]+) generated_tokens=([^ ]+) done_reason=([^ ]+)/gu,
  )];
  const match = matches.at(-1);
  if (!match) return null;
  return {
    model: match[1] ?? null,
    requestMs: numberOrNull(match[2]),
    ollamaTotalMs: numberOrNull(match[3]),
    modelLoadMs: numberOrNull(match[4]),
    promptEvalMs: numberOrNull(match[5]),
    generationMs: numberOrNull(match[6]),
    promptTokens: numberOrNull(match[7]),
    generatedTokens: numberOrNull(match[8]),
    doneReason: match[9] ?? null,
  };
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error || port === 0
        ? reject(error ?? new Error("Could not allocate a loopback port."))
        : resolvePort(port));
    });
  });
}

async function waitForHealthyService(service: ManagedProcess, port: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (service.exitCode !== undefined) throw new Error("Temporary benchmark orchestrator exited before health check.");
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
    } catch {
      // The isolated process may still be binding its loopback port.
    }
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  throw new Error("Temporary benchmark orchestrator did not become healthy.");
}

async function modelState(): Promise<OllamaModelState> {
  try {
    const [tagsResponse, psResponse] = await Promise.all([
      fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(5_000) }),
      fetch("http://127.0.0.1:11434/api/ps", { signal: AbortSignal.timeout(5_000) }),
    ]);
    if (!tagsResponse.ok || !psResponse.ok) return { available: false, loaded: "unknown" };
    const tags: unknown = await tagsResponse.json();
    const processes: unknown = await psResponse.json();
    const tagModels = typeof tags === "object" && tags !== null && "models" in tags && Array.isArray(tags.models)
      ? tags.models
      : [];
    const processModels = typeof processes === "object" && processes !== null && "models" in processes && Array.isArray(processes.models)
      ? processes.models
      : [];
    const available = tagModels.some((item) => typeof item === "object" && item !== null && "name" in item && item.name === model);
    const loaded = processModels.some((item) => typeof item === "object" && item !== null && "name" in item && item.name === model)
      ? "loaded"
      : "not_loaded";
    return { available, loaded };
  } catch {
    return { available: false, loaded: "unknown" };
  }
}

function benchmarkAnalysis(): QaPersistedAnalysisRunRecord {
  const contentSha256 = "b".repeat(64);
  return {
    id: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    conversationId: "33333333-3333-4333-8333-333333333333",
    analysisId: "qa-benchmark-structural",
    repositoryUrl: "https://github.com/sentinelops/benchmark-fixture",
    revision: "benchmark-revision-v1",
    status: "completed",
    completedAt: new Date("2026-12-03T00:00:00.000Z"),
    reportSummary: {
      rulesetVersion: "qa-static-v3",
      detectedStack: ["TypeScript"],
      inspectedFileCount: 1,
      findingCount: 0,
      limitations: ["No se ejecutó código del repositorio."],
      testExecution: { status: "not_executed", reason: "El benchmark solo usa hechos estructurales." },
      codeIntelligence: {
        version: "qa-code-intelligence-v3",
        analyzedFileCount: 1,
        parsedFileCount: 1,
        symbolCount: 1,
        relationCount: 0,
        languageCounts: { javascript: 0, typescript: 1, python: 0, csharp: 0, unsupported: 0 },
        parseDiagnosticCount: 0,
        unavailablePythonFileCount: 0,
        unavailableCsharpFileCount: 0,
        structuralIndex: {
          files: [{
            path: "src/benchmark.ts",
            contentSha256,
            language: "typescript",
            status: "parsed",
            parseDiagnostics: 0,
            physicalLines: 12,
            codeLines: 9,
            cyclomaticComplexity: 2,
            maxNesting: 1,
            metricPrecision: {
              physicalLines: "exact_under_model",
              codeLines: "exact_under_model",
              cyclomaticComplexity: "exact_under_model",
              maxNesting: "exact_under_model",
            },
            symbols: [{
              id: "benchmark-handler",
              name: "handleBenchmark",
              kind: "function",
              startLine: 3,
              endLine: 10,
              parameterCount: 1,
              cyclomaticComplexity: 2,
            }],
            relations: [],
          }],
          documentationClaims: [],
          manifests: [],
        },
      },
    },
    inventory: {
      selectionStrategy: "category_priority_v1",
      discoveredFiles: 1,
      selectedFiles: 1,
      categories: [
        { category: "manifest", discovered: 0, selected: 0 },
        { category: "test_configuration", discovered: 0, selected: 0 },
        { category: "source", discovered: 1, selected: 1 },
        { category: "test", discovered: 0, selected: 0 },
        { category: "documentation", discovered: 0, selected: 0 },
        { category: "other", discovered: 0, selected: 0 },
      ],
      testFiles: { discovered: 0, selected: 0 },
    },
    findings: [],
  };
}

async function main(): Promise<void> {
  if (resolve(process.cwd()) !== resolve(apiDirectory)) {
    throw new Error("Run this command from the apps/api workspace.");
  }
  if (!existsSync(pythonExecutable)) throw new Error("The local orchestrator virtual environment is unavailable.");
  await mkdir(reportDirectory, { recursive: true });

  const initialState = await modelState();
  if (!initialState.available) throw new Error(`${model} is not available from local Ollama.`);
  const port = await findFreeLoopbackPort();
  const service = new ManagedProcess(
    "qa-ollama-benchmark-orchestrator",
    pythonExecutable,
    ["-m", "uvicorn", "sentinelops_ai_orchestrator.app:app", "--app-dir", "src", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: orchestratorDirectory,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_ENV: "test",
        SENTINELOPS_ENV: "development",
        AI_ORCHESTRATOR_API_KEY: serviceKey,
        PYTHONDONTWRITEBYTECODE: "1",
        OLLAMA_BASE_URL: "http://127.0.0.1:11434",
        OLLAMA_CHAT_MODEL: model,
        OLLAMA_CHAT_TIMEOUT_SECONDS: "90",
        OLLAMA_CHAT_PRELOAD_TIMEOUT_SECONDS: "120",
        OLLAMA_CHAT_KEEP_ALIVE_SECONDS: String(keepAliveSeconds),
      },
    },
    [serviceKey],
  );
  const startedAt = new Date();
  let cleanup: "passed" | "failed" = "failed";
  let operationError: unknown = null;
  const report: Record<string, unknown> = {
    kind: "sentinelops_qa_ollama_benchmark_v1",
    runId,
    startedAt: startedAt.toISOString(),
    model,
    ollamaAvailable: initialState.available,
    initialModelState: initialState.loaded,
    configuration: {
      outputTokenBudget,
      keepAliveSeconds,
      context: "bounded structural context; no repository bodies or prompt text retained",
      citationContract: "request-scoped aliases with server-side canonical resolution",
    },
  };
  try {
    await waitForHealthyService(service, port);
    const warmupStarted = performance.now();
    const warmupResponse = await fetch(`http://127.0.0.1:${port}/chat/warmup`, {
      method: "POST",
      headers: { authorization: `Bearer ${serviceKey}` },
      signal: AbortSignal.timeout(125_000),
    });
    const warmupDurationMs = Math.round((performance.now() - warmupStarted) * 10) / 10;
    report.warmup = { status: warmupResponse.ok ? "passed" : "failed", durationMs: warmupDurationMs };
    if (!warmupResponse.ok) throw new Error(`Chat warmup failed with HTTP ${warmupResponse.status}.`);

    const originalServiceKey = process.env.AI_ORCHESTRATOR_API_KEY;
    process.env.AI_ORCHESTRATOR_API_KEY = serviceKey;
    try {
      const requests: Array<Record<string, unknown>> = [];
      const measuringFetch: typeof fetch = async (input, init) => {
        const started = performance.now();
        const response = await fetch(input, init);
        requests.push({ httpStatus: response.status, httpDurationMs: Math.round((performance.now() - started) * 10) / 10 });
        return response;
      };
      const provider = createOptionalLocalQaAssistantProvider({
        QA_ASSISTANT_GENERATION_ENABLED: "true",
        AI_ORCHESTRATOR_URL: `http://127.0.0.1:${port}`,
      }, measuringFetch);
      if (!provider) throw new Error("Could not configure local benchmark provider.");
      const analysis = benchmarkAnalysis();
      const runs: Array<Record<string, unknown>> = [];
      for (const name of ["first_generation", "second_generation"] as const) {
        const stdoutStart = service.stdout.length;
        const stderrStart = service.stderr.length;
        const started = performance.now();
        const answer = await answerQaQuestion({
          analysis,
          question: "¿Qué función se identificó y qué límite tiene esta evidencia estructural?",
          provider,
        });
        const totalDurationMs = Math.round((performance.now() - started) * 10) / 10;
        const request = requests.at(-1) ?? null;
        const metrics = extractMetrics([
          service.stdout.slice(stdoutStart),
          service.stderr.slice(stderrStart),
        ].join("\n"));
        runs.push({
          name,
          generationStatus: answer.generation.status,
          rejectionCode: answer.generation.rejectionCode ?? null,
          model: answer.generation.model ?? null,
          citationCount: answer.citations.length,
          totalDurationMs,
          httpStatus: request?.httpStatus ?? null,
          httpDurationMs: request?.httpDurationMs ?? null,
          validationAndAssemblyMs: request ? Math.max(0, Math.round((totalDurationMs - Number(request.httpDurationMs)) * 10) / 10) : null,
          metrics: metrics ?? {
            model: null, requestMs: null, ollamaTotalMs: null, modelLoadMs: null,
            promptEvalMs: null, generationMs: null, promptTokens: null, generatedTokens: null, doneReason: null,
          },
        });
      }
      report.generations = runs;
    } finally {
      if (originalServiceKey === undefined) delete process.env.AI_ORCHESTRATOR_API_KEY;
      else process.env.AI_ORCHESTRATOR_API_KEY = originalServiceKey;
    }
  } catch (error: unknown) {
    // Keep the retained artifact useful without persisting a transport error,
    // prompt, response, path or credential from the failed operation.
    operationError = error;
    report.failure = "benchmark_operation_failed";
  } finally {
    cleanup = await service.stop() === "stopped" ? "passed" : "failed";
    report.cleanup = cleanup;
    report.completedAt = new Date().toISOString();
  }
  const markdown = [
    "# SentinelOps QA Ollama benchmark",
    "",
    `- Run ID: \`${runId}\``,
    `- Model: \`${model}\``,
    `- Initial model state: \`${initialState.loaded}\``,
    `- Cleanup: \`${cleanup}\``,
    "- The JSON report records only aggregate timing, status and Ollama counters; it excludes prompts, generated text, IDs, credentials and repository bodies.",
    "",
    `Reproduce: \`npm.cmd --prefix apps/api run benchmark:qa-ollama\``,
  ].join("\n");
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await writeFile(markdownPath, `${markdown}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({ runId, reportPath, markdownPath, cleanup }));
  if (operationError !== null) {
    throw operationError instanceof Error ? operationError : new Error("QA Ollama benchmark operation failed.");
  }
  if (cleanup !== "passed") process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error("QA Ollama benchmark failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
