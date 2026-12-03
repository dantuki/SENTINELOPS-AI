import { randomBytes } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { Pool } from "pg";

import {
  POSTGRES_IMAGE,
  parseDockerPort,
  redactSecrets,
} from "./inc001-isolated-lib.js";
import {
  assertPostgresContainerIdentity,
  buildPostgresContainerArgs,
  cleanupTemporaryPostgresContainer,
} from "./postgres-integration-lifecycle.js";
import {
  registerTerminationHandlers,
  TerminationController,
  type CommandResult,
} from "./inc001-runner-lifecycle.js";
import { ManagedProcess } from "./managed-process.js";

const image = POSTGRES_IMAGE;
const database = `sentinelops_phase31_isolation_${Date.now()}`;
const user = "sentinelops_test";
const password = randomBytes(32).toString("base64url");
const runId = randomBytes(16).toString("hex");
const containerName = `sentinelops-postgres-integration-${runId}`;
const cidfilePath = resolve(tmpdir(), `${containerName}.cid`);
const apiDirectory = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = resolve(apiDirectory, "..", "..");
const orchestratorDirectory = resolve(repositoryRoot, "services", "ai-orchestrator");
const csharpAnalyzerProject = resolve(repositoryRoot, "services", "csharp-code-intelligence", "SentinelOps.CSharpAnalyzer.csproj");
const pythonExecutable = resolve(
  orchestratorDirectory,
  ".venv",
  process.platform === "win32" ? "Scripts" : "bin",
  process.platform === "win32" ? "python.exe" : "python",
);
const migrations = ["001", "002", "003", "004", "005", "006", "007", "008", "009", "010", "011"];
const termination = new TerminationController();
const generativeE2e = process.env.QA_ASSISTANT_REAL_E2E === "true";

function stage(name: string, status: "passed" | "failed"): void {
  if (generativeE2e) {
    // The wrapper turns these bounded markers into a retained report without
    // recording fixtures, passwords, tokens, or generated prose.
    console.log(`QA_GENERATIVE_E2E_STAGE ${name} ${status}`);
  }
}

function throwIfTerminated(): void {
  termination.throwIfTerminated("PostgreSQL integration");
}

function runCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    printOutput?: boolean;
  } = {},
): CommandResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 120_000,
  });
  return {
    status: result.status,
    stdout: result.stdout?.trim() ?? "",
    stderr: result.stderr?.trim() || result.error?.message || "",
    errorCode: (result.error as NodeJS.ErrnoException | undefined)?.code,
    timedOut:
      (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  };
}

function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    printOutput?: boolean;
  } = {},
): string {
  throwIfTerminated();
  const result = runCommand(command, args, options);
  throwIfTerminated();
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args[0] ?? ""} failed: ${result.stderr || result.stdout || "unknown error"}`,
    );
  }
  if (options.printOutput && result.stdout) {
    console.log(result.stdout);
  }
  return result.stdout;
}

function docker(args: string[]): string {
  return run("docker", args);
}

function runDocker(args: string[]): CommandResult {
  return runCommand("docker", args);
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => {
        if (error || port === 0) reject(error ?? new Error("Could not select a loopback port."));
        else resolvePort(port);
      });
    });
  });
}

async function waitForPythonAstService(process_: ManagedProcess, port: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (process_.exitCode !== undefined) {
      throw new Error(`Temporary Python AST service exited before health check (exit ${process_.exitCode}).`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) return;
    } catch {
      // The service may still be starting. The process state is checked above.
    }
    await delay(200);
  }
  throw new Error("Temporary Python AST service did not become healthy within 30 seconds.");
}

async function warmUpChatForGenerativeE2e(port: number, serviceKey: string): Promise<void> {
  if (!generativeE2e) return;
  const response = await fetch(`http://127.0.0.1:${port}/chat/warmup`, {
    method: "POST",
    headers: { authorization: `Bearer ${serviceKey}` },
    // The server enforces a dedicated 120-second preload budget. The client
    // only allows a small connection/transport margin and never changes the
    // normal 90-second inference budget.
    signal: AbortSignal.timeout(125_000),
  });
  if (!response.ok) {
    throw new Error(`Temporary chat preload failed with HTTP ${response.status}.`);
  }
  const body: unknown = await response.json();
  if (
    typeof body !== "object" || body === null ||
    !("model" in body) || typeof body.model !== "string" || !body.model
  ) {
    throw new Error("Temporary chat preload returned an invalid response.");
  }
}

async function waitForPostgres(port: number): Promise<void> {
  const pool = new Pool({
    host: "127.0.0.1",
    port,
    database,
    user,
    password,
    max: 1,
    connectionTimeoutMillis: 1_000,
    statement_timeout: 2_000,
    query_timeout: 2_500,
  });
  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      throwIfTerminated();
      try {
        const result = await pool.query<{ name: string }>(
          "SELECT current_database() AS name",
        );
        throwIfTerminated();
        if (result.rows[0]?.name !== database) {
          throw new Error("Temporary database identity check failed.");
        }
        return;
      } catch (error: unknown) {
        if (termination.reason !== null) {
          throw error;
        }
        await delay(1_000);
      }
    }
    throw new Error("Temporary PostgreSQL did not become ready in 60 seconds.");
  } finally {
    await pool.end();
  }
}

function migrationEnvironment(port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    NODE_ENV: "test",
    POSTGRES_HOST: "127.0.0.1",
    POSTGRES_PORT: String(port),
    POSTGRES_DB: database,
    POSTGRES_USER: user,
    POSTGRES_PASSWORD: password,
  };
}

async function verifyMigrations(port: number): Promise<void> {
  const pool = new Pool({
    host: "127.0.0.1",
    port,
    database,
    user,
    password,
    max: 1,
  });
  try {
    const identity = await pool.query<{ name: string }>(
      "SELECT current_database() AS name",
    );
    if (identity.rows[0]?.name !== database) {
      throw new Error("Refusing to inspect a database other than the temporary test DB.");
    }
    const applied = await pool.query<{ version: string }>(
      "SELECT version FROM public.schema_migrations ORDER BY version",
    );
    if (
      applied.rows.map((row) => row.version).join(",") !==
      migrations.join(",")
    ) {
      throw new Error("Expected migration versions 001 through 011.");
    }
    const tables = await pool.query<{ missing: string[] }>(
      `
        SELECT array_agg(expected.name ORDER BY expected.name) AS missing
        FROM unnest($1::text[]) AS expected(name)
        WHERE to_regclass('public.' || expected.name) IS NULL
      `,
      [[
        "workspaces",
        "projects",
        "project_sources",
        "documents",
        "document_chunks",
        "incidents",
        "investigations",
        "evidence_records",
        "users",
        "sessions",
        "workspace_memberships",
        "project_memberships",
        "security_audit_events",
        "auth_login_rate_limits",
        "retrieval_events",
        "retrieval_event_items",
        "qa_conversations",
        "qa_conversation_messages",
        "qa_analysis_runs",
        "qa_analysis_findings",
        "qa_analysis_jobs",
        "qa_analysis_job_events",
      ]],
    );
    if (tables.rows[0]?.missing?.length) {
      throw new Error(`Missing expected tables: ${tables.rows[0].missing.join(", ")}.`);
    }
    const indexes = await pool.query<{ count: number }>(
      `
        SELECT count(*)::integer AS count
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname = ANY($1::text[])
      `,
      [[
        "idx_document_chunks_embedding_hnsw",
        "uq_documents_project_content_sha256",
        "uq_incidents_project_external_reference",
        "idx_sessions_user_active",
        "idx_project_memberships_user",
        "idx_security_audit_events_occurred",
      ]],
    );
    if (indexes.rows[0]?.count !== 6) {
      throw new Error("Expected vector, idempotency, session, membership and audit indexes.");
    }
    const constraints = await pool.query<{ count: number }>(
      `
        SELECT count(*)::integer AS count
        FROM pg_constraint
        WHERE conname = ANY($1::text[])
      `,
      [[
        "uq_projects_id_workspace",
        "project_memberships_project_id_workspace_id_fkey",
        "project_memberships_workspace_id_user_id_fkey",
        "fk_document_chunks_document_project",
        "fk_investigations_project",
        "fk_evidence_project",
      ]],
    );
    if (constraints.rows[0]?.count !== 6) {
      throw new Error("Expected composite tenant and project integrity constraints.");
    }
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  if (resolve(process.cwd()) !== resolve(apiDirectory)) {
    throw new Error("Run this command from the apps/api workspace.");
  }
  const unregisterTerminationHandlers = registerTerminationHandlers(
    (signal, listener) => {
      process.on(signal, listener);
    },
    (signal, listener) => {
      process.off(signal, listener);
    },
    termination,
  );
  let operationError: unknown = null;
  let cidfile: string | null = null;
  let pythonAstService: ManagedProcess | null = null;
  let pythonAstStopState: "stopped" | "failed" | "unknown" | null = null;
  let cleanupResult: ReturnType<typeof cleanupTemporaryPostgresContainer> | null =
    null;
  try {
    const dockerRunEnvironment: NodeJS.ProcessEnv = {
      ...process.env,
      POSTGRES_PASSWORD: password,
    };
    const started = runCommand(
      "docker",
      buildPostgresContainerArgs({
        name: containerName,
        runId,
        cidfile: cidfilePath,
        image,
        database,
        user,
      }),
      { env: dockerRunEnvironment },
    );
    throwIfTerminated();
    if (started.status !== 0 || !started.stdout) {
      throw new Error(
        `Docker could not start the temporary PostgreSQL container: ${started.stderr || started.stdout || "unknown error"}`,
      );
    }
    try {
      cidfile = (await readFile(cidfilePath, "utf8")).trim();
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    throwIfTerminated();

    const portBinding = docker(["port", containerName, "5432/tcp"]);
    const port = parseDockerPort(portBinding);
    const inspected = JSON.parse(docker(["inspect", containerName])) as unknown;
    const inspectedEntry = Array.isArray(inspected) ? inspected[0] : inspected;
    const inspectedId =
      typeof inspectedEntry === "object" &&
      inspectedEntry !== null &&
      "Id" in inspectedEntry &&
      typeof inspectedEntry.Id === "string"
        ? inspectedEntry.Id
        : null;
    const expectedId = cidfile ?? inspectedId;
    if (!expectedId) {
      throw new Error("Could not establish the temporary container identity.");
    }
    assertPostgresContainerIdentity(inspected, {
      id: expectedId,
      name: containerName,
      runId,
      image,
      port,
    });
    await waitForPostgres(port);
    stage("temporary_postgres", "passed");

    const serviceKey = randomBytes(32).toString("base64url");
    const pythonAstPort = await findFreeLoopbackPort();
    if (!existsSync(pythonExecutable)) {
      throw new Error("The isolated Python AST service virtual environment is unavailable.");
    }
    pythonAstService = new ManagedProcess(
      "python-ast-service",
      pythonExecutable,
      [
        "-m",
        "uvicorn",
        "sentinelops_ai_orchestrator.app:app",
        "--app-dir",
        "src",
        "--host",
        "127.0.0.1",
        "--port",
        String(pythonAstPort),
      ],
      {
        cwd: orchestratorDirectory,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          NODE_ENV: "test",
          // The orchestrator deliberately accepts only configured runtime
          // environments. This is a process-local development value, never a
          // mutation of the user's normal environment or .env.
          SENTINELOPS_ENV: "development",
          AI_ORCHESTRATOR_API_KEY: serviceKey,
          PYTHONDONTWRITEBYTECODE: "1",
          // This isolated QA run uses only a local, finite chat preload. It
          // neither inherits nor changes the user's normal Ollama settings.
          OLLAMA_BASE_URL: "http://127.0.0.1:11434",
          OLLAMA_CHAT_MODEL: "qwen3.5:4b",
          OLLAMA_CHAT_TIMEOUT_SECONDS: "90",
          OLLAMA_CHAT_PRELOAD_TIMEOUT_SECONDS: "120",
          OLLAMA_CHAT_KEEP_ALIVE_SECONDS: "600",
        },
      },
      [serviceKey],
    );
    await waitForPythonAstService(pythonAstService, pythonAstPort);
    stage("temporary_orchestrator", "passed");
    await warmUpChatForGenerativeE2e(pythonAstPort, serviceKey);
    if (generativeE2e) stage("chat_preload", "passed");

    // This builds SentinelOps' own parser only; it never restores, builds, or
    // executes the imported repository fixture.
    run("dotnet", ["build", csharpAnalyzerProject, "--configuration", "Release"]);

    const env = {
      ...migrationEnvironment(port),
      AI_ORCHESTRATOR_URL: `http://127.0.0.1:${pythonAstPort}`,
      AI_ORCHESTRATOR_API_KEY: serviceKey,
      SENTINELOPS_ENV: "development",
    };
    const node = process.execPath;
    const migrate = () =>
      run(node, ["--experimental-transform-types", "--import=./scripts/node-ts-register.mjs", "src/migrate.ts"], {
        cwd: apiDirectory,
        env,
        printOutput: true,
      });
    migrate();
    await verifyMigrations(port);
    migrate();
    await verifyMigrations(port);
    stage("migrations_001_011", "passed");

    run(
      node,
      [
        "--experimental-transform-types",
        "--import=./scripts/node-ts-register.mjs",
        "--test",
        "--test-concurrency=1",
        "--test-reporter=spec",
        "tests/project-isolation.integration.test.ts",
        "tests/security.integration.test.ts",
      ],
      { cwd: apiDirectory, env, printOutput: true },
    );
    stage("authentication_and_isolation", "passed");
    run(
      node,
      [
        "--experimental-transform-types",
        "--import=./scripts/node-ts-register.mjs",
        "--test",
        "--test-concurrency=1",
        "--test-reporter=spec",
        "tests/qa-code-intelligence.integration.test.ts",
      ],
      { cwd: apiDirectory, env, printOutput: true },
    );
    stage(generativeE2e ? "generation_persistence_and_reload" : "qa_persistence_and_reload", "passed");
    throwIfTerminated();
    console.log("Isolated PostgreSQL migrations and integration tests passed.");
  } catch (error: unknown) {
    operationError = error;
  } finally {
    if (pythonAstService) {
      pythonAstStopState = await pythonAstService.stop();
      // Uvicorn may flush the final request log while its process is being
      // stopped, so read the bounded, redacted buffers afterwards.
      const orchestratorDiagnostics = [
        pythonAstService.stderr,
        pythonAstService.stdout,
      ].filter(Boolean).join("\n").slice(-4_000);
      if (pythonAstStopState !== "stopped") {
        operationError ??= new Error(
          `Temporary Python AST service cleanup was not verified (${pythonAstStopState}).`,
        );
      }
      if (operationError !== null && orchestratorDiagnostics) {
        const original = operationError instanceof Error
          ? operationError.message
          : "PostgreSQL integration execution failed.";
        operationError = new Error(
          `${original}; temporary orchestrator diagnostics: ${orchestratorDiagnostics}`,
        );
      }
    }
    if (cidfile === null) {
      try {
        cidfile = (await readFile(cidfilePath, "utf8")).trim();
      } catch (error: unknown) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          operationError ??= error;
        }
      }
    }
    try {
      cleanupResult = cleanupTemporaryPostgresContainer({
        containerName,
        runId,
        image,
        cidfile,
        runDocker,
      });
    } catch (error: unknown) {
      const detail = redactSecrets(
        error instanceof Error ? error.message : "unknown cleanup error",
        [password],
      );
      cleanupResult = {
        success: false,
        container: "unknown",
        volume: "unknown",
        volumeName: null,
        errors: [`Temporary PostgreSQL cleanup failed: ${detail}`],
      };
    }
    try {
      await unlink(cidfilePath);
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        cleanupResult.errors.push("Could not remove the temporary container ID file.");
        cleanupResult.success = false;
      }
    }
    unregisterTerminationHandlers();
    if (cleanupResult) stage("cleanup", cleanupResult.success ? "passed" : "failed");
  }

  if (operationError !== null || !cleanupResult.success) {
    const errors = [
      operationError instanceof Error
        ? operationError.message
        : operationError === null
          ? null
          : "PostgreSQL integration execution failed.",
      ...cleanupResult.errors,
    ].filter((message): message is string => message !== null);
    throw new Error(errors.join("; "));
  }
  if (
    cleanupResult.container !== "removed" &&
    cleanupResult.container !== "not_created"
  ) {
    throw new Error("Temporary PostgreSQL container removal was not verified.");
  }
}

void main().catch((error: unknown) => {
  console.error(
    "PostgreSQL integration gate failed:",
    redactSecrets(
      error instanceof Error ? error.message : "Unknown error.",
      [password],
    ),
  );
  process.exitCode =
    termination.reason === "SIGINT"
      ? 130
      : termination.reason === "SIGTERM"
        ? 143
        : 1;
});
