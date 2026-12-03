import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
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
import { AuthRepository } from "../src/auth-repository.js";
import { ProductRepository } from "../src/product-repository.js";
import { QA_BROWSER_E2E_FIXTURE_REPOSITORY } from "../src/qa-browser-e2e-fixture.js";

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
const browserE2e = process.env.QA_BROWSER_E2E === "true";

function stage(name: string, status: "passed" | "failed"): void {
  if (generativeE2e || browserE2e) {
    // The wrapper turns these bounded markers into a retained report without
    // recording fixtures, passwords, tokens, or generated prose.
    console.log(`QA_GENERATIVE_E2E_STAGE ${name} ${status}`);
  }
}

async function waitForHttpService(process_: ManagedProcess, url: string, label: string): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (process_.exitCode !== undefined) {
      throw new Error(`${label} exited before it became ready (exit ${process_.exitCode}).`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000), redirect: "manual" });
      if (response.status >= 200 && response.status < 500) return;
    } catch {
      // The temporary process may still be binding its loopback port.
    }
    await delay(200);
  }
  throw new Error(`${label} did not become ready within 45 seconds.`);
}

interface BrowserE2eSeed {
  email: string;
  password: string;
  outsiderEmail: string;
  outsiderPassword: string;
  workspaceName: string;
  primaryProjectName: string;
  secondaryProjectName: string;
  primaryProjectId: string;
}

async function seedBrowserE2e(
  port: number,
  suffix: string,
): Promise<BrowserE2eSeed> {
  const pool = new Pool({
    host: "127.0.0.1",
    port,
    database,
    user,
    password,
    max: 1,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 2_000,
    query_timeout: 2_500,
  });
  const browserPassword = `Browser-${randomBytes(18).toString("base64url")}`;
  const outsiderPassword = `Browser-${randomBytes(18).toString("base64url")}`;
  const ownerEmail = `browser-owner-${suffix}@example.test`;
  const outsiderEmail = `browser-outsider-${suffix}@example.test`;
  try {
    const auth = new AuthRepository(pool);
    const owner = await auth.createInitialAdmin(ownerEmail, browserPassword, {});
    await auth.createUser(outsiderEmail, outsiderPassword, owner.id, {});
    const product = new ProductRepository(pool);
    const workspaceName = "Browser E2E Workspace";
    const workspace = await product.createWorkspace({
      slug: `browser-e2e-${suffix}`,
      name: workspaceName,
    }, owner.id);
    const primaryProjectName = "Browser E2E Primary";
    const secondaryProjectName = "Browser E2E Secondary";
    const primary = await product.createProject(workspace.id, {
      slug: `primary-${suffix}`,
      name: primaryProjectName,
    }, owner.id);
    const secondary = await product.createProject(workspace.id, {
      slug: `secondary-${suffix}`,
      name: secondaryProjectName,
    }, owner.id);
    if (!primary || !secondary) throw new Error("Could not create isolated Browser E2E projects.");
    return {
      email: ownerEmail,
      password: browserPassword,
      outsiderEmail,
      outsiderPassword,
      workspaceName,
      primaryProjectName,
      secondaryProjectName,
      primaryProjectId: primary.id,
    };
  } finally {
    await pool.end();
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
  if (!generativeE2e && !browserE2e) return;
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

async function removeOwnedNextTypeIncludes(webDirectory: string, distDirectory: string): Promise<void> {
  if (!/^\.next-browser-e2e-[a-f0-9]{32}$/u.test(distDirectory)) {
    throw new Error("Refusing to edit tsconfig for an unrecognized Browser E2E build directory.");
  }
  const tsconfigPath = resolve(webDirectory, "tsconfig.json");
  const contents = await readFile(tsconfigPath, "utf8");
  const escaped = distDirectory.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const filtered = contents
    .replace(new RegExp(`^\\s*"${escaped}/types/\\*\\*/\\*.ts",?\\r?\\n`, "gmu"), "")
    .replace(new RegExp(`^\\s*"${escaped}/dev/types/\\*\\*/\\*.ts",?\\r?\\n`, "gmu"), "");
  if (filtered !== contents) await writeFile(tsconfigPath, filtered, "utf8");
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
  const browserServices: ManagedProcess[] = [];
  let browserDistDir: string | null = null;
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
    if (generativeE2e) {
      await warmUpChatForGenerativeE2e(pythonAstPort, serviceKey);
      stage("chat_preload", "passed");
    }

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

    if (browserE2e) {
      const browserApiPort = await findFreeLoopbackPort();
      const browserWebPort = await findFreeLoopbackPort();
      const browserSeed = await seedBrowserE2e(port, runId.slice(0, 12));
      const browserArtifactDirectory = resolve(tmpdir(), `sentinelops-qa-browser-e2e-${runId}`);
      browserDistDir = `.next-browser-e2e-${runId}`;
      await mkdir(browserArtifactDirectory, { recursive: true });
      const browserApiEnvironment: NodeJS.ProcessEnv = {
        ...env,
        NODE_ENV: "test",
        API_HOST: "127.0.0.1",
        API_PORT: String(browserApiPort),
        APP_ORIGIN: `http://127.0.0.1:${browserWebPort}`,
        SESSION_COOKIE_SECURE: "false",
        QA_BROWSER_E2E_FIXTURE: "true",
        QA_ASSISTANT_GENERATION_ENABLED: "false",
      };
      const startBrowserApi = (generationMode: "disabled" | "real" | "reject"): ManagedProcess => {
        const service = new ManagedProcess(
          `browser-e2e-product-api-${generationMode}`,
          node,
          ["--experimental-transform-types", "--import=./scripts/node-ts-register.mjs", "src/server.ts"],
          {
            cwd: apiDirectory,
            env: {
              ...browserApiEnvironment,
              QA_ASSISTANT_GENERATION_ENABLED: generationMode === "disabled" ? "false" : "true",
              QA_BROWSER_E2E_GENERATION_MODE: generationMode,
            },
          },
          [password, serviceKey, browserSeed.password, browserSeed.outsiderPassword],
        );
        browserServices.push(service);
        return service;
      };

      let browserApi = startBrowserApi("disabled");
      await waitForHttpService(browserApi, `http://127.0.0.1:${browserApiPort}/health`, "Temporary Browser E2E API");
      stage("browser_api_deterministic", "passed");

      const webDirectory = resolve(repositoryRoot, "apps", "web");
      const nextBinary = resolve(repositoryRoot, "node_modules", "next", "dist", "bin", "next");
      const webEnvironment: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_ENV: "production",
        PRODUCT_API_URL: `http://127.0.0.1:${browserApiPort}`,
        SENTINELOPS_NEXT_DIST_DIR: browserDistDir,
      };
      // Next owns this explicitly named distDir and it is removed only after
      // the matching test server is stopped.
      run(node, [nextBinary, "build"], { cwd: webDirectory, env: webEnvironment, printOutput: true });
      const browserWeb = new ManagedProcess(
        "browser-e2e-next-web",
        node,
        [nextBinary, "start", "--hostname", "127.0.0.1", "--port", String(browserWebPort)],
        { cwd: webDirectory, env: webEnvironment },
        [password, browserSeed.password, browserSeed.outsiderPassword],
      );
      browserServices.push(browserWeb);
      await waitForHttpService(browserWeb, `http://127.0.0.1:${browserWebPort}/login`, "Temporary Browser E2E web");
      stage("browser_web", "passed");

      const playwrightEnvironment: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        QA_BROWSER_E2E_URL: `http://127.0.0.1:${browserWebPort}`,
        QA_BROWSER_E2E_EMAIL: browserSeed.email,
        QA_BROWSER_E2E_PASSWORD: browserSeed.password,
        QA_BROWSER_E2E_OUTSIDER_EMAIL: browserSeed.outsiderEmail,
        QA_BROWSER_E2E_OUTSIDER_PASSWORD: browserSeed.outsiderPassword,
        QA_BROWSER_E2E_WORKSPACE_NAME: browserSeed.workspaceName,
        QA_BROWSER_E2E_PRIMARY_PROJECT_NAME: browserSeed.primaryProjectName,
        QA_BROWSER_E2E_SECONDARY_PROJECT_NAME: browserSeed.secondaryProjectName,
        QA_BROWSER_E2E_PRIMARY_PROJECT_ID: browserSeed.primaryProjectId,
        QA_BROWSER_E2E_REPOSITORY_URL: QA_BROWSER_E2E_FIXTURE_REPOSITORY,
        QA_BROWSER_E2E_ARTIFACT_DIR: browserArtifactDirectory,
      };
      run(
        node,
        [resolve(repositoryRoot, "node_modules", "@playwright", "test", "cli.js"), "test", "--config=playwright.config.ts", "--grep", "deterministic|unavailable API"],
        { cwd: webDirectory, env: playwrightEnvironment, printOutput: true },
      );
      stage("browser_deterministic", "passed");

      const deterministicStop = await browserApi.stop();
      if (deterministicStop !== "stopped") {
        throw new Error(`Temporary deterministic Browser E2E API cleanup was not verified (${deterministicStop}).`);
      }

      let expectedGeneration = "unavailable";
      try {
        await warmUpChatForGenerativeE2e(pythonAstPort, serviceKey);
        expectedGeneration = "used";
        stage("chat_preload", "passed");
      } catch {
        // The browser still exercises the safe deterministic fallback. This is
        // recorded as an unavailable generative subcase rather than a PASS.
        stage("chat_preload", "failed");
      }
      browserApi = startBrowserApi("real");
      await waitForHttpService(browserApi, `http://127.0.0.1:${browserApiPort}/health`, "Temporary generative Browser E2E API");
      const generativeResultEnvironment = {
        ...playwrightEnvironment,
        QA_BROWSER_E2E_EXPECT_GENERATION: expectedGeneration,
      };
      const browserGenerationOutput = run(
        node,
        [resolve(repositoryRoot, "node_modules", "@playwright", "test", "cli.js"), "test", "--config=playwright.config.ts", "--grep", "generative QA"],
        { cwd: webDirectory, env: generativeResultEnvironment, printOutput: true },
      );
      if (browserGenerationOutput.includes("QA_BROWSER_E2E_GENERATION used")) {
        stage("browser_generative", "passed");
      } else if (browserGenerationOutput.includes("QA_BROWSER_E2E_GENERATION unavailable")) {
        stage("browser_generation_unavailable", "passed");
      } else {
        throw new Error("Browser generative test completed without a declared generation outcome.");
      }

      const realGenerationStop = await browserApi.stop();
      if (realGenerationStop !== "stopped") {
        throw new Error(`Temporary real Browser E2E API cleanup was not verified (${realGenerationStop}).`);
      }
      browserApi = startBrowserApi("reject");
      await waitForHttpService(browserApi, `http://127.0.0.1:${browserApiPort}/health`, "Temporary rejected Browser E2E API");
      const rejectedBrowserOutput = run(
        node,
        [resolve(repositoryRoot, "node_modules", "@playwright", "test", "cli.js"), "test", "--config=playwright.config.ts", "--grep", "generative QA"],
        {
          cwd: webDirectory,
          env: { ...playwrightEnvironment, QA_BROWSER_E2E_EXPECT_GENERATION: "rejected" },
          printOutput: true,
        },
      );
      if (!rejectedBrowserOutput.includes("QA_BROWSER_E2E_GENERATION rejected")) {
        throw new Error("Browser fallback test completed without the expected rejection marker.");
      }
      stage("browser_generation_rejected", "passed");
    } else {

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
    }
    throwIfTerminated();
    console.log("Isolated PostgreSQL migrations and integration tests passed.");
  } catch (error: unknown) {
    operationError = error;
  } finally {
    for (const service of [...browserServices].reverse()) {
      const stopState = await service.stop();
      if (stopState !== "stopped") {
        operationError ??= new Error(
          `Temporary Browser E2E service cleanup was not verified (${service.label}: ${stopState}).`,
        );
      }
    }
    if (browserDistDir !== null) {
      const webDirectory = resolve(repositoryRoot, "apps", "web");
      const ownedDistDir = resolve(webDirectory, browserDistDir);
      if (
        /^\.next-browser-e2e-[a-f0-9]{32}$/u.test(browserDistDir) &&
        ownedDistDir.startsWith(`${webDirectory}${process.platform === "win32" ? "\\" : "/"}`)
      ) {
        try {
          await rm(ownedDistDir, { recursive: true, force: true });
          await removeOwnedNextTypeIncludes(webDirectory, browserDistDir);
        } catch {
          operationError ??= new Error("Could not remove the owned temporary Next.js build directory.");
        }
      } else {
        operationError ??= new Error("Refusing to remove an unrecognized Browser E2E build directory.");
      }
    }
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
