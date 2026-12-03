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
const reportDirectory = resolve(tmpdir(), "sentinelops-qa-generative-e2e");
const logPath = resolve(reportDirectory, `${runId}.log`);
const reportPath = resolve(reportDirectory, `${runId}.json`);
const expectedStages = [
  "temporary_postgres",
  "temporary_orchestrator",
  "chat_preload",
  "migrations_001_011",
  "authentication_and_isolation",
  "generation_persistence_and_reload",
  "cleanup",
] as const;

type StageName = (typeof expectedStages)[number];
type StageStatus = "passed" | "failed" | "missing";

function safeLogText(value: string): string {
  const inheritedSecrets = [
    process.env.AI_ORCHESTRATOR_API_KEY,
    process.env.POSTGRES_PASSWORD,
  ].filter((secret): secret is string => typeof secret === "string" && secret.length > 0);
  return redactSecrets(value, inheritedSecrets);
}

function parseStages(log: string): Record<StageName, StageStatus> {
  const stages = Object.fromEntries(
    expectedStages.map((stage) => [stage, "missing"]),
  ) as Record<StageName, StageStatus>;
  for (const line of log.split(/\r?\n/u)) {
    const match = /^QA_GENERATIVE_E2E_STAGE ([a-z0-9_]+) (passed|failed)$/u.exec(line.trim());
    if (!match || !expectedStages.includes(match[1] as StageName)) continue;
    stages[match[1] as StageName] = match[2] as Exclude<StageStatus, "missing">;
  }
  return stages;
}

async function run(): Promise<void> {
  if (resolve(process.cwd()) !== resolve(apiDirectory)) {
    throw new Error("Run this command from the apps/api workspace.");
  }
  await mkdir(reportDirectory, { recursive: true });

  const child = spawn(
    process.execPath,
    [
      "--experimental-transform-types",
      "--import=./scripts/node-ts-register.mjs",
      "scripts/run-postgres-integration.ts",
    ],
    {
      cwd: apiDirectory,
      env: {
        ...process.env,
        QA_ASSISTANT_REAL_E2E: "true",
        QA_ASSISTANT_GENERATION_ENABLED: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  const chunks: string[] = [];
  const capture = (chunk: Buffer): void => {
    chunks.push(safeLogText(chunk.toString("utf8")));
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);

  const outcome = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; spawnError: string | null }>((resolveOutcome) => {
    child.once("error", (error) => {
      resolveOutcome({ exitCode: null, signal: null, spawnError: error.name });
    });
    child.once("close", (exitCode, signal) => {
      resolveOutcome({ exitCode, signal, spawnError: null });
    });
  });
  const completedAt = new Date();
  const log = chunks.join("");
  const stages = parseStages(log);
  const cleanup = stages.cleanup;
  const passed = outcome.exitCode === 0 && outcome.spawnError === null && cleanup === "passed";
  const report = {
    kind: "sentinelops_qa_generative_e2e_v1",
    runId,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    durationMs: completedAt.getTime() - startedAt.getTime(),
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    spawnError: outcome.spawnError,
    passed,
    stages,
    cleanup,
    logPath,
    // The log is local and sanitized. Its path is retained rather than
    // streaming potentially long test output to a UI transport.
    logBytes: Buffer.byteLength(log, "utf8"),
  };
  await writeFile(logPath, log, { encoding: "utf8", mode: 0o600 });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  console.log(JSON.stringify({
    runId,
    exitCode: outcome.exitCode,
    passed,
    cleanup,
    reportPath,
    logPath,
  }));
  if (!passed) process.exitCode = outcome.exitCode === 0 ? 1 : (outcome.exitCode ?? 1);
}

void run().catch(async (error: unknown) => {
  const detail = error instanceof Error ? error.message : "unknown error";
  console.error("QA generative E2E wrapper failed:", safeLogText(detail));
  process.exitCode = 1;
});
