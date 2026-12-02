import {
  answerQaQuestion,
  createOptionalLocalQaAssistantProvider,
} from "../src/qa-assistant.js";
import type { QaPersistedAnalysisRunRecord } from "../src/qa-conversation-repository.js";

const contentSha256 = "a".repeat(64);

const analysis: QaPersistedAnalysisRunRecord = {
  id: "11111111-1111-4111-8111-111111111111",
  projectId: "22222222-2222-4222-8222-222222222222",
  conversationId: "33333333-3333-4333-8333-333333333333",
  analysisId: "qa-111111111111111111111111",
  repositoryUrl: "https://github.com/example/structural-fixture",
  revision: "0123456789abcdef0123456789abcdef01234567",
  status: "completed",
  completedAt: new Date("2026-12-02T00:00:00.000Z"),
  reportSummary: {
    rulesetVersion: "qa-static-v3",
    detectedStack: ["TypeScript"],
    inspectedFileCount: 1,
    findingCount: 0,
    limitations: ["No se ejecutó código del repositorio."],
    testExecution: { status: "not_executed", reason: "La prueba usa solo hechos estructurales." },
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
          path: "src/orders.ts",
          contentSha256,
          language: "typescript",
          status: "parsed",
          parseDiagnostics: 0,
          physicalLines: 22,
          codeLines: 18,
          cyclomaticComplexity: 6,
          maxNesting: 2,
          metricPrecision: {
            physicalLines: "exact_under_model",
            codeLines: "exact_under_model",
            cyclomaticComplexity: "exact_under_model",
            maxNesting: "exact_under_model",
          },
          symbols: [{
            id: "symbol-orders-handler",
            name: "handleOrder",
            kind: "function",
            startLine: 4,
            endLine: 19,
            parameterCount: 2,
            cyclomaticComplexity: 6,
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

const provider = createOptionalLocalQaAssistantProvider();
if (!provider) {
  throw new Error("QA_ASSISTANT_GENERATION_ENABLED=true is required for this local smoke test.");
}

const startedAt = performance.now();
const answer = await answerQaQuestion({
  analysis,
  question: "¿Qué complejidad tiene handleOrder y qué no permite concluir esa métrica?",
  provider,
});
const elapsedMs = Math.round((performance.now() - startedAt) * 10) / 10;

if (answer.generation.status !== "used" || answer.mode !== "generative") {
  throw new Error("Local QA generation did not return a validated response.");
}
if (answer.citations.some((citation) =>
  citation.projectId !== analysis.projectId ||
  citation.analysisId !== analysis.analysisId ||
  citation.commitSha !== analysis.revision,
)) {
  throw new Error("Local QA generation escaped the authorized analysis scope.");
}

console.log(JSON.stringify({
  generation: answer.generation,
  citationTypes: answer.citations.map((citation) => citation.type),
  citationCount: answer.citations.length,
  latencyMs: elapsedMs,
  interpretationLength: answer.interpretation?.length ?? 0,
}));
