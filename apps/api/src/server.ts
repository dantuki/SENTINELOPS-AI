import { Pool } from "pg";
import { AuthRepository } from "./auth-repository.js";
import { assertAiServiceAuthConfiguration } from "./ai-service-auth.js";
import { defaultSecurityConfig } from "./auth-security.js";
import { buildApp } from "./app.js";
import { registerChatRoutes } from "./chat-routes.js";
import { DocumentChunkRepository } from "./chunk-repository.js";
import { registerChunkRoutes } from "./chunk-routes.js";
import { registerDocumentRoutes } from "./document-routes.js";
import { DocumentRepository } from "./document-repository.js";
import { registerEmbeddingRoutes } from "./embedding-routes.js";
import { registerInvestigationRoutes } from "./investigation-routes.js";
import { registerIngestionRoutes } from "./ingestion-routes.js";
import { registerProductRoutes } from "./product-routes.js";
import { ProductRepository } from "./product-repository.js";
import { registerQaRoutes } from "./qa-routes.js";
import { GithubImportError } from "./github-repository-import.js";
import { QaAnalysisJobRepository } from "./qa-analysis-job-repository.js";
import { QaAnalysisJobRunner } from "./qa-analysis-job-runner.js";
import { registerQaAnalysisJobRoutes } from "./qa-analysis-job-routes.js";
import { createOptionalLocalQaAssistantProvider } from "./qa-assistant.js";
import { registerQaAssistantRoutes } from "./qa-assistant-routes.js";
import { QaConversationRepository } from "./qa-conversation-repository.js";
import { browserE2eGithubFixtureFetch } from "./qa-browser-e2e-fixture.js";
import { registerQaConversationRoutes } from "./qa-conversation-routes.js";
import { isQaPersistenceSchemaReady } from "./qa-persistence.js";
import { registerSourceRoutes } from "./source-routes.js";
import { ProjectSourceRepository } from "./source-repository.js";
import { PostgresRetrievalTraceStore } from "./retrieval-trace.js";

function createPostgresPool(): Pool | undefined {
  const database = process.env.POSTGRES_DB;
  const user = process.env.POSTGRES_USER;
  const password = process.env.POSTGRES_PASSWORD;
  const rawPort = process.env.POSTGRES_PORT ?? "5432";
  const port = Number(rawPort);

  if (
    !database ||
    !user ||
    !password ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return undefined;
  }

  return new Pool({
    host: process.env.POSTGRES_HOST ?? "127.0.0.1",
    port,
    database,
    user,
    password,
    max: 5,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30000,
    statement_timeout: 2000,
    query_timeout: 2500,
  });
}

async function main(): Promise<void> {
  assertAiServiceAuthConfiguration();
  const host = process.env.API_HOST ?? "127.0.0.1";
  const rawPort = process.env.API_PORT ?? "3001";
  const port = Number(rawPort);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("API_PORT debe ser un puerto válido entre 1 y 65535.");
  }

  const postgresPool = createPostgresPool();
  const authRepository = postgresPool
    ? new AuthRepository(postgresPool)
    : undefined;
  const securityConfig = defaultSecurityConfig();

  const app = buildApp({
    authRepository,
    securityConfig,
    ...(postgresPool
      ? {
          postgresHealthCheck: async () => {
            await postgresPool.query("SELECT 1");
          },
        }
      : {}),
  });

  let qaPersistenceReady = false;
  if (postgresPool) {
    try {
      qaPersistenceReady = await isQaPersistenceSchemaReady(postgresPool);
      if (!qaPersistenceReady) {
        app.log.warn(
          "QA persistence schema is incomplete; QA memory and durable jobs are unavailable",
        );
      }
    } catch (error: unknown) {
      app.log.error({ err: error }, "Could not verify QA persistence schema");
    }
  }

  const productRepository = postgresPool
    ? new ProductRepository(postgresPool)
    : undefined;

  const sourceRepository = postgresPool
    ? new ProjectSourceRepository(postgresPool)
    : undefined;

  const documentRepository = postgresPool
    ? new DocumentRepository(postgresPool)
    : undefined;

  const chunkRepository = postgresPool
    ? new DocumentChunkRepository(postgresPool)
    : undefined;

  const qaConversationRepository = postgresPool && qaPersistenceReady
    ? new QaConversationRepository(postgresPool)
    : undefined;

  const qaAnalysisJobRepository = postgresPool && qaPersistenceReady
    ? new QaAnalysisJobRepository(postgresPool)
    : undefined;

  // This fixture can only be enabled by the isolated Browser E2E process;
  // production and ordinary development keep the real public GitHub fetch.
  const qaBrowserE2eFetch = browserE2eGithubFixtureFetch(process.env);
  // The rejection path is exercised separately from real Ollama generation.
  // It is impossible to enable outside the explicitly isolated Browser E2E
  // process and returns no repository content or production-style response.
  const qaBrowserE2eRejectionProvider = qaBrowserE2eFetch &&
    process.env.QA_BROWSER_E2E_GENERATION_MODE === "reject"
    ? {
        explain: async () => ({
          model: "browser-e2e-contract-fixture",
          interpretation: "This text must not be persisted as a local explanation.",
          citationEvidenceIds: ["browser-e2e-unknown-evidence"],
        }),
      }
    : undefined;

  const qaAnalysisJobRunner = qaAnalysisJobRepository && sourceRepository && qaConversationRepository
    ? new QaAnalysisJobRunner(qaAnalysisJobRepository, {
        sourceStore: sourceRepository,
        conversationStore: qaConversationRepository,
        ...(qaBrowserE2eFetch ? { fetchImpl: qaBrowserE2eFetch } : {}),
        onError: (error, jobId) => {
          if (error instanceof GithubImportError) {
            app.log.error({
              jobId,
              errorCode: error.code,
              githubStatus: error.status,
              githubRequestId: error.rateLimit?.requestId ?? null,
              rateLimitRemaining: error.rateLimit?.remaining ?? null,
              rateLimitResetAt: error.rateLimit?.resetAt ?? null,
              retryAfterSeconds: error.rateLimit?.retryAfterSeconds ?? null,
            }, "QA analysis job failed at GitHub");
            return;
          }
          app.log.error({ jobId, errorCode: "internal_analysis_error" }, "QA analysis job failed");
        },
      })
    : undefined;

  if (qaAnalysisJobRunner) {
    try {
      const interrupted = await qaAnalysisJobRunner.failInterruptedJobs();
      if (interrupted > 0) {
        app.log.warn({ interrupted }, "Marked interrupted QA jobs as failed after startup");
      }
    } catch (error: unknown) {
      app.log.error({ err: error }, "Could not reconcile interrupted QA jobs");
    }
  }

  registerProductRoutes(app, productRepository);
  registerQaRoutes(app, {
    sourceStore: sourceRepository,
    conversationStore: qaConversationRepository,
    ...(qaBrowserE2eFetch ? { fetchImpl: qaBrowserE2eFetch } : {}),
  });
  registerQaAnalysisJobRoutes(app, {
    jobStore: qaAnalysisJobRepository,
    runner: qaAnalysisJobRunner,
    conversationStore: qaConversationRepository,
  });
  registerQaConversationRoutes(app, qaConversationRepository);
  registerQaAssistantRoutes(app, {
    conversationStore: qaConversationRepository,
    generationProvider: qaBrowserE2eRejectionProvider ?? createOptionalLocalQaAssistantProvider(),
  });
  registerSourceRoutes(app, sourceRepository);
  registerDocumentRoutes(app, documentRepository);
  registerChunkRoutes(app, chunkRepository);
  registerEmbeddingRoutes(app, chunkRepository);
  registerIngestionRoutes(
    app,
    {
      sources: sourceRepository,
      documents: documentRepository,
      chunks: chunkRepository,
      incidents: productRepository,
    },
  );
  registerInvestigationRoutes(app, chunkRepository, {
    ...(postgresPool ? { traceStore: new PostgresRetrievalTraceStore(postgresPool) } : {}),
  });
  registerChatRoutes(app);

  postgresPool?.on("error", () => {
    app.log.error("Unexpected PostgreSQL pool error");
  });

  app.addHook("onClose", async () => {
    if (postgresPool) {
      await postgresPool.end();
    }
  });

  try {
    const address = await app.listen({ host, port });
    app.log.info({ address }, "SentinelOps product API started");
  } catch (error: unknown) {
    app.log.error({ err: error }, "Failed to start product API");
    await app.close();
    process.exitCode = 1;
  }
}

void main();
