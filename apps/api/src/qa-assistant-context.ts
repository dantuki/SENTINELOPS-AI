import { createHash } from "node:crypto";

import type { QaPersistedAnalysisRunRecord } from "./qa-conversation-repository.js";

/**
 * A durable QA report contains several evidence classes.  A finding is only
 * one of them: structural facts are equally useful for a repository that has
 * no rule findings.  These references never contain a repository body.
 */
export type QaAssistantEvidenceType =
  | "finding"
  | "code_symbol"
  | "structural_relation"
  | "metric"
  | "manifest"
  | "documentation_claim"
  | "inspected_file";

export interface QaAssistantCitation {
  type: QaAssistantEvidenceType;
  /** Stable only within the named project, analysis and revision. */
  evidenceId: string;
  label: string;
  projectId: string;
  analysisId: string;
  commitSha: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  contentSha256?: string;
  /** Kept for API consumers that previously displayed the durable finding id. */
  findingId?: string;
}

export interface QaAssistantContextEvidence {
  citation: QaAssistantCitation;
  /** A short, body-free fact the model may discuss, not an instruction. */
  verifiedFact: string;
}

export interface QaAssistantContext {
  analysisId: string;
  projectId: string;
  revision: string;
  inspectedFileCount: number;
  selectedFileCount: number;
  /** This ordering is selection order, not an evidence relevance guarantee. */
  evidence: QaAssistantContextEvidence[];
  limitations: string[];
  truncated: boolean;
}

// qwen3.5:4b is configured locally with a 4096-token window. Reserve space
// for the orchestrator policy, strict JSON schema and a 700-token answer;
// this is an input-character budget, not a token claim.
export const QA_ASSISTANT_MAX_CONTEXT_EVIDENCE = 10;
export const QA_ASSISTANT_MAX_CONTEXT_EVIDENCE_CHARS = 5_500;
const MAX_FACT_CHARS = 600;

interface Candidate extends QaAssistantContextEvidence {
  score: number;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function compact(value: string, maximum = MAX_FACT_CHARS): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length <= maximum ? normalized : `${normalized.slice(0, Math.max(0, maximum - 1))}…`;
}

function normalize(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("es-CO");
}

function queryTerms(question: string): string[] {
  return [...new Set(normalize(question).split(/[^\p{L}\p{N}_.\/-]+/u)
    .filter((term) => term.length >= 3))].slice(0, 20);
}

function scoreFor(questionTerms: readonly string[], text: string, type: QaAssistantEvidenceType): number {
  const normalized = normalize(text);
  const matches = questionTerms.reduce((total, term) => total + (normalized.includes(term) ? 1 : 0), 0);
  const question = questionTerms.join(" ");
  let intent = 0;
  if (type === "code_symbol" && /funcion|metodo|clase|servicio|controlador|simbolo/u.test(question)) intent = 4;
  if (type === "structural_relation" && /relacion|modulo|import|dependenc|herencia|implementa/u.test(question)) intent = 4;
  if (type === "metric" && /complej|metrica|anidam|linea/u.test(question)) intent = 5;
  if (type === "documentation_claim" && /readme|documentacion|corrobor/u.test(question)) intent = 5;
  if (type === "manifest" && /tecnolog|stack|manifest|paquete|framework/u.test(question)) intent = 5;
  if (type === "finding" && /problema|hallazgo|riesgo|correg|seguridad/u.test(question)) intent = 5;
  if (type === "inspected_file" && /archivo|inspeccion|alcance|muestra/u.test(question)) intent = 3;
  return matches * 10 + intent;
}

function citationBase(
  analysis: QaPersistedAnalysisRunRecord,
  type: QaAssistantEvidenceType,
  evidenceId: string,
  label: string,
  location: Pick<QaAssistantCitation, "filePath" | "startLine" | "endLine" | "contentSha256"> = {},
): QaAssistantCitation {
  return {
    type,
    evidenceId,
    label: compact(label, 240),
    projectId: analysis.projectId,
    analysisId: analysis.analysisId,
    commitSha: analysis.revision,
    ...location,
  };
}

function candidate(
  analysis: QaPersistedAnalysisRunRecord,
  questionTerms: readonly string[],
  type: QaAssistantEvidenceType,
  evidenceId: string,
  label: string,
  verifiedFact: string,
  location: Pick<QaAssistantCitation, "filePath" | "startLine" | "endLine" | "contentSha256"> = {},
): Candidate {
  return {
    citation: citationBase(analysis, type, evidenceId, label, location),
    verifiedFact: compact(verifiedFact),
    score: scoreFor(questionTerms, `${label} ${verifiedFact} ${location.filePath ?? ""}`, type),
  };
}

function stableRelationId(
  filePath: string,
  contentSha256: string,
  relation: { kind: string; from: string; to: string; startLine: number },
): string {
  return `relation-${hash([filePath, contentSha256, relation.kind, relation.from, relation.to, relation.startLine].join("\u0000")).slice(0, 24)}`;
}

function stableSymbolId(
  filePath: string,
  contentSha256: string,
  symbol: { id?: string; kind: string; name: string; startLine: number },
): string {
  return symbol.id ?? `symbol-${hash([filePath, contentSha256, symbol.kind, symbol.name, symbol.startLine].join("\u0000")).slice(0, 24)}`;
}

/**
 * Builds a bounded, body-free context from one already-authorized persisted
 * analysis.  The LLM gets no URLs, credentials, file content, or ability to
 * choose a project/revision; every usable evidence id is minted here.
 */
export function buildQaAssistantContext(
  analysis: QaPersistedAnalysisRunRecord,
  question: string,
): QaAssistantContext {
  const terms = queryTerms(question);
  const candidates: Candidate[] = [];
  for (const finding of analysis.findings) {
    const findingCandidate = candidate(
      analysis,
      terms,
      "finding",
      `finding:${finding.id}`,
      finding.title,
      `${finding.description} Recomendación registrada: ${finding.recommendation}`,
      {
        filePath: finding.evidence.filePath,
        startLine: finding.evidence.startLine,
        endLine: finding.evidence.endLine,
        contentSha256: finding.evidence.contentSha256,
      },
    );
    findingCandidate.citation.findingId = finding.id;
    candidates.push(findingCandidate);
  }

  const index = analysis.reportSummary.codeIntelligence?.structuralIndex;
  for (const file of index?.files ?? []) {
    const fileLocation = { filePath: file.path, contentSha256: file.contentSha256 };
    candidates.push(candidate(
      analysis,
      terms,
      "inspected_file",
      `file:${file.path}:${file.contentSha256}`,
      `Archivo inspeccionado: ${file.path}`,
      `${file.path} fue seleccionado; AST=${file.status}; diagnósticos sintácticos=${file.parseDiagnostics}.`,
      fileLocation,
    ));
    for (const symbol of file.symbols) {
      const symbolId = stableSymbolId(file.path, file.contentSha256, symbol);
      const symbolName = symbol.qualifiedName ?? symbol.name;
      const location = { ...fileLocation, startLine: symbol.startLine, endLine: symbol.endLine };
      candidates.push(candidate(
        analysis,
        terms,
        "code_symbol",
        `symbol:${symbolId}`,
        `${symbol.kind} ${symbolName}`,
        `${symbol.kind} ${symbolName} declarado en ${file.path}:${symbol.startLine}–${symbol.endLine}; parámetros=${symbol.parameterCount ?? "no aplicable"}.`,
        location,
      ));
      if (typeof symbol.cyclomaticComplexity === "number") {
        candidates.push(candidate(
          analysis,
          terms,
          "metric",
          `metric:${symbolId}:cyclomatic_complexity`,
          `Complejidad ciclomática de ${symbolName}`,
          `${symbolName} tiene complejidad ciclomática ${symbol.cyclomaticComplexity} bajo el modelo sintáctico del analizador; no representa flujo de datos ni ejecución.`,
          location,
        ));
      }
    }
    for (const relation of file.relations) {
      candidates.push(candidate(
        analysis,
        terms,
        "structural_relation",
        stableRelationId(file.path, file.contentSha256, relation),
        `${relation.kind}: ${relation.from} → ${relation.to}`,
        `Relación sintáctica ${relation.kind}: ${relation.from} → ${relation.to} en ${file.path}:${relation.startLine}; resolución=${relation.resolution}. No demuestra ejecución.`,
        { ...fileLocation, startLine: relation.startLine, endLine: relation.startLine },
      ));
    }
    if (file.cyclomaticComplexity !== undefined && file.cyclomaticComplexity !== null) {
      candidates.push(candidate(
        analysis,
        terms,
        "metric",
        `metric:file:${file.path}:${file.contentSha256}:cyclomatic_complexity`,
        `Complejidad de archivo ${file.path}`,
        `${file.path} tiene complejidad ciclomática agregada ${file.cyclomaticComplexity} bajo el modelo sintáctico del analizador.`,
        fileLocation,
      ));
    }
  }

  for (const manifest of index?.manifests ?? []) {
    candidates.push(candidate(
      analysis,
      terms,
      "manifest",
      `manifest:${manifest.path}:${manifest.contentSha256}`,
      `Manifiesto ${manifest.path}`,
      `${manifest.path} tiene estado ${manifest.status}${manifest.kind ? ` (${manifest.kind})` : ""}${manifest.targetFrameworks?.length ? `; frameworks=${manifest.targetFrameworks.join(", ")}` : ""}${manifest.packageReferences?.length ? `; paquetes declarados=${manifest.packageReferences.slice(0, 24).join(", ")}` : ""}.`,
      { filePath: manifest.path, contentSha256: manifest.contentSha256 },
    ));
  }

  for (const claim of index?.documentationClaims ?? []) {
    const location = claim.filePath && claim.contentSha256
      ? { filePath: claim.filePath, contentSha256: claim.contentSha256, startLine: claim.readmeLine, endLine: claim.readmeLine }
      : {};
    candidates.push(candidate(
      analysis,
      terms,
      "documentation_claim",
      `documentation:${claim.id}`,
      `README ${claim.kind}: ${claim.documentedValue}`,
      `README declara ${claim.kind}=${claim.documentedValue}; estado=${claim.status}${claim.observedPath ? `; evidencia estructural=${claim.observedPath}` : ""}.`,
      location,
    ));
  }

  const unique = new Map<string, Candidate>();
  for (const item of candidates) {
    if (!unique.has(item.citation.evidenceId)) unique.set(item.citation.evidenceId, item);
  }
  const sorted = [...unique.values()].sort((left, right) =>
    right.score - left.score || left.citation.evidenceId.localeCompare(right.citation.evidenceId),
  );
  const selected: QaAssistantContextEvidence[] = [];
  // Count the compact JSON array representation, including brackets and
  // separators, so the published context budget is an invariant rather than
  // an approximation. `item` is a conservative upper bound because it also
  // contains the internal ranking score which is not emitted.
  let serializedChars = 2;
  let truncated = false;
  for (const item of sorted) {
    const projectedSize = JSON.stringify(item).length;
    const separatorChars = selected.length === 0 ? 0 : 1;
    if (
      selected.length >= QA_ASSISTANT_MAX_CONTEXT_EVIDENCE ||
      serializedChars + separatorChars + projectedSize > QA_ASSISTANT_MAX_CONTEXT_EVIDENCE_CHARS
    ) {
      truncated = true;
      continue;
    }
    selected.push({ citation: item.citation, verifiedFact: item.verifiedFact });
    serializedChars += separatorChars + projectedSize;
  }

  const limitations = [
    ...analysis.reportSummary.limitations,
    "El contexto contiene metadatos persistidos y referencias verificables, no cuerpos ni extractos del repositorio.",
    "Las relaciones son sintácticas; no prueban carga, ejecución ni comportamiento en producción.",
    ...(analysis.inventory.selectedFiles < analysis.inventory.discoveredFiles
      ? ["La inspección cubrió una muestra seleccionada, no todo el repositorio descubierto."]
      : []),
    ...(truncated ? ["El contexto generativo fue truncado por presupuesto; la selección no acredita relevancia completa."] : []),
  ];
  return {
    analysisId: analysis.analysisId,
    projectId: analysis.projectId,
    revision: analysis.revision,
    inspectedFileCount: analysis.reportSummary.inspectedFileCount,
    selectedFileCount: analysis.inventory.selectedFiles,
    evidence: selected,
    limitations: [...new Set(limitations)],
    truncated,
  };
}

export function citationsFromContext(
  context: QaAssistantContext,
  types?: readonly QaAssistantEvidenceType[],
  maximum = 8,
): QaAssistantCitation[] {
  const allowed = types ? new Set(types) : undefined;
  return context.evidence
    .filter((item) => !allowed || allowed.has(item.citation.type))
    .slice(0, maximum)
    .map((item) => item.citation);
}
