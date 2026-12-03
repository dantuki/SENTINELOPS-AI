import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { redactSecrets } from "./inc001-isolated-lib.js";

const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const runId = randomBytes(16).toString("hex");
const startedAt = new Date();
const reportDirectory = resolve(tmpdir(), "sentinelops-qa-browser-e2e");
const logPath = resolve(reportDirectory, `${runId}.log`);
const reportPath = resolve(reportDirectory, `${runId}.json`);
const requiredStages = [
  "temporary_postgres",
  "temporary_orchestrator",
  "migrations_001_011",
  "browser_api_deterministic",
  "browser_web",
  "browser_deterministic",
  "chat_preload",
  "browser_generative",
  "browser_generation_rejected",
  "cleanup",
] as const;

type RequiredStage = (typeof requiredStages)[number];

function safeLog(value: string): string {
  return redactSecrets(value, [
    process.env.AI_ORCHESTRATOR_API_KEY,
    process.env.POSTGRES_PASSWORD,
  ].filter((value): value is string => typeof value === "string" && value.length > 0));
}

function stageStatus(log: string, stage: string): "passed" | "failed" | "missing" {
  const expression = new RegExp(`^QA_GENERATIVE_E2E_STAGE ${stage} (passed|failed)$`, "mu");
  return expression.exec(log)?.[1] as "passed" | "failed" | undefined ?? "missing";
}

async function main(): Promise<void> {
  if (resolve(process.cwd()) !== resolve(apiDirectory)) {
    throw new Error("Run this command from the apps/api workspace.");
  }
  await mkdir(reportDirectory, { recursive: true });
  const child = spawn(
    process.execPath,
    ["--experimental-transform-types", "--import=./scripts/node-ts-register.mjs", "scripts/run-postgres-integration.ts"],
    {
      cwd: apiDirectory,
      env: { ...process.env, QA_BROWSER_E2E: "true" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const chunks: string[] = [];
  const capture = (chunk: Buffer): void => chunks.push(safeLog(chunk.toString("utf8")));
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const outcome = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; spawnError: string | null }>((resolveOutcome) => {
    child.once("error", (error) => resolveOutcome({ exitCode: null, signal: null, spawnError: error.name }));
    child.once("close", (exitCode, signal) => resolveOutcome({ exitCode, signal, spawnError: null }));
  });
  const completedAt = new Date();
  const log = chunks.join("");
  const stages = Object.fromEntries(requiredStages.map((name) => [name, stageStatus(log, name)])) as Record<RequiredStage, "passed" | "failed" | "missing">;
  const generation = log.includes("QA_BROWSER_E2E_GENERATION used")
    ? "used"
    : log.includes("QA_BROWSER_E2E_GENERATION rejected")
      ? "rejected"
      : log.includes("QA_BROWSER_E2E_GENERATION unavailable")
        ? "unavailable"
        : "not_verified";
  const browserGenerative = stageStatus(log, "browser_generative");
  const browserGenerationRejected = stageStatus(log, "browser_generation_rejected");
  const browserGenerationUnavailable = stageStatus(log, "browser_generation_unavailable");
  const passed = outcome.exitCode === 0 && outcome.spawnError === null &&
    Object.values(stages).every((status) => status === "passed") &&
    browserGenerative === "passed" && browserGenerationRejected === "passed";
  const report = {
    kind: "sentinelops_qa_browser_e2e_v1",
    runId,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    durationMs: completedAt.getTime() - startedAt.getTime(),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    spawnError: outcome.spawnError,
    passed,
    stages,
    generation,
    browserGenerative,
    browserGenerationRejected,
    browserGenerationUnavailable,
    cleanup: stageStatus(log, "cleanup"),
    logPath,
    logBytes: Buffer.byteLength(log, "utf8"),
  };
  await writeFile(logPath, log, { encoding: "utf8", mode: 0o600 });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(JSON.stringify({ runId, exitCode: outcome.exitCode, passed, generation, reportPath, logPath }));
  if (!passed) process.exitCode = outcome.exitCode === 0 ? 1 : (outcome.exitCode ?? 1);
}

void main().catch((error: unknown) => {
  console.error("QA Browser E2E wrapper failed:", safeLog(error instanceof Error ? error.message : "unknown error"));
  process.exitCode = 1;
});
