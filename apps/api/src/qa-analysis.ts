import { createHash } from "node:crypto";
import {
  analyzeRepositoryCode,
  findDynamicEvalCalls,
  type QaCodeIntelligenceReport,
  type QaCsharpAstFileMetrics,
  type QaPythonAstFileMetrics,
} from "./code-intelligence.js";

export const QA_RULESET_VERSION = "qa-static-v2";

export type QaFindingCategory =
  | "configuration"
  | "quality"
  | "security"
  | "testing";

export type QaFindingImportance = "info" | "warning" | "high";

export type QaInventoryCategory =
  | "manifest"
  | "test_configuration"
  | "source"
  | "test"
  | "documentation"
  | "other";

export interface QaInventoryCategoryCount {
  category: QaInventoryCategory;
  discovered: number;
  selected: number;
}

/** Metadata from the repository tree. It never contains downloaded file bodies. */
export interface QaRepositoryInventory {
  selectionStrategy: "category_priority_v1";
  discoveredFiles: number;
  selectedFiles: number;
  categories: QaInventoryCategoryCount[];
  testFiles: {
    discovered: number;
    selected: number;
  };
}

export interface QaSourceFile {
  path: string;
  content: string;
  contentSha256: string;
  byteLength: number;
}

export interface QaFindingEvidence {
  filePath: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  contentSha256: string;
}

export interface QaFinding {
  id: string;
  ruleId: string;
  ruleVersion: string;
  category: QaFindingCategory;
  importance: QaFindingImportance;
  title: string;
  description: string;
  whyItMatters: string;
  recommendation: string;
  verificationStatus: "verified_static";
  evidence: QaFindingEvidence;
}

export interface QaAnalysisInput {
  repositoryUrl: string;
  revision: string;
  files: QaSourceFile[];
  inventory: QaRepositoryInventory;
  pythonMetrics?: QaPythonAstFileMetrics[];
  csharpMetrics?: QaCsharpAstFileMetrics[];
}

export interface QaAnalysisReport {
  analysisId: string;
  rulesetVersion: string;
  repositoryUrl: string;
  revision: string;
  detectedStack: string[];
  inventory: QaRepositoryInventory;
  inspectedFiles: Array<Pick<QaSourceFile, "path" | "contentSha256" | "byteLength">>;
  checksPerformed: string[];
  findings: QaFinding[];
  codeIntelligence: QaCodeIntelligenceReport;
  limitations: string[];
  testExecution: {
    status: "not_executed";
    reason: string;
  };
}

const PRIVATE_KEY_MARKER = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u;
const SENSITIVE_ASSIGNMENT = /\b(?:api[_-]?key|password|secret|token)\b\s*[:=]\s*(["'`])[^"'`\r\n]+\1/giu;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+\/-]{8,}/gu;
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function lineFor(content: string, expression: RegExp): number | null {
  const match = expression.exec(content);
  if (!match || match.index === undefined) return null;
  return content.slice(0, match.index).split(/\r?\n/u).length;
}

function lineText(content: string, line: number): string {
  return content.split(/\r?\n/u)[line - 1] ?? "";
}

function redactExcerpt(value: string): string {
  const redacted = value
    .replace(PRIVATE_KEY_MARKER, "-----BEGIN … PRIVATE KEY----- [redactado]")
    .replace(SENSITIVE_ASSIGNMENT, (match) => {
      const separator = match.includes(":") ? ":" : "=";
      const name = match.slice(0, match.indexOf(separator)).trim();
      return `${name}${separator} [redactado]`;
    })
    .replace(BEARER_TOKEN, "Bearer [redactado]");

  return redacted.length > 240 ? `${redacted.slice(0, 237)}…` : redacted;
}

function finding(input: Omit<QaFinding, "id" | "ruleVersion" | "verificationStatus">): QaFinding {
  const identity = [
    input.ruleId,
    input.evidence.filePath,
    input.evidence.startLine,
    input.evidence.contentSha256,
  ].join(":");

  return {
    ...input,
    id: `qa-${hash(identity).slice(0, 20)}`,
    ruleVersion: QA_RULESET_VERSION,
    verificationStatus: "verified_static",
  };
}

function evidenceFor(file: QaSourceFile, line: number): QaFindingEvidence {
  return {
    filePath: file.path,
    startLine: line,
    endLine: line,
    excerpt: redactExcerpt(lineText(file.content, line)),
    contentSha256: file.contentSha256,
  };
}

function detectStack(files: readonly QaSourceFile[]): string[] {
  const paths = new Set(files.map((file) => file.path.toLowerCase()));
  const stacks: string[] = [];
  if (paths.has("package.json")) stacks.push("Node.js");
  if ([...paths].some((path) => /\.(?:ts|tsx)$/u.test(path))) stacks.push("TypeScript");
  if (paths.has("next.config.ts") || paths.has("next.config.js") || paths.has("next.config.mjs")) {
    stacks.push("Next.js");
  }
  if ([...paths].some((path) => /\.(?:jsx|tsx)$/u.test(path))) stacks.push("React");
  if ([...paths].some((path) => /\.py$/u.test(path))) stacks.push("Python");
  if ([...paths].some((path) => /\.cs$/u.test(path))) stacks.push("C#");
  if ([...paths].some((path) => /(?:\.csproj|\.slnx?)$/u.test(path))) stacks.push(".NET");
  return stacks;
}

function hasDeclaredScript(value: unknown, scriptName: string): boolean {
  if (typeof value !== "object" || value === null || !("scripts" in value)) return false;
  const scripts = (value as Record<string, unknown>)["scripts"];
  return (
    typeof scripts === "object" &&
    scripts !== null &&
    scriptName in scripts &&
    typeof (scripts as Record<string, unknown>)[scriptName] === "string" &&
    (scripts as Record<string, string>)[scriptName].trim().length > 0
  );
}

/**
 * Applies a small, deterministic rule set to already downloaded text files.
 * It intentionally never executes imported code or presents a global quality score.
 */
export function analyzeQaProject(input: QaAnalysisInput): QaAnalysisReport {
  const files = [...input.files].sort((left, right) => comparePaths(left.path, right.path));
  const findings: QaFinding[] = [];
  const codeIntelligence = analyzeRepositoryCode(files, input.pythonMetrics, input.csharpMetrics);
  const checksPerformed = [
    "Inventario de metadatos y selección acotada por categorías",
    "Detección de stack mediante manifiestos y extensiones",
    "Configuración declarada de pruebas y lint",
    "Patrones estáticos de claves privadas y llamadas dinámicas con AST en TypeScript/JavaScript",
    "Estructura Python mediante AST estándar cuando el servicio interno acotado está disponible",
    "Estructura C# mediante Roslyn en un proceso local aislado cuando el componente está disponible",
  ];
  const packageFile = files.find((file) => file.path === "package.json");

  if (packageFile) {
    try {
      const manifest: unknown = JSON.parse(packageFile.content);
      if (!hasDeclaredScript(manifest, "test")) {
        findings.push(finding({
          ruleId: "qa.testing.missing_test_script",
          category: "testing",
          importance: "info",
          title: "No hay script de pruebas declarado",
          description: "El manifiesto package.json no declara un script npm llamado test.",
          whyItMatters: "No permite concluir que no existan pruebas, pero dificulta ejecutar una comprobación estándar de forma explícita.",
          recommendation: "Declara el comando de pruebas verificable en scripts.test cuando el proyecto lo soporte.",
          evidence: evidenceFor(packageFile, lineFor(packageFile.content, /"scripts"\s*:/u) ?? 1),
        }));
      }
      if (!hasDeclaredScript(manifest, "lint")) {
        findings.push(finding({
          ruleId: "qa.configuration.missing_lint_script",
          category: "configuration",
          importance: "info",
          title: "No hay script de lint declarado",
          description: "El manifiesto package.json no declara un script npm llamado lint.",
          whyItMatters: "El análisis no ejecutó herramientas externas; un script declarado haría verificable la política de lint del proyecto.",
          recommendation: "Declara scripts.lint si el proyecto tiene una herramienta de lint configurada.",
          evidence: evidenceFor(packageFile, lineFor(packageFile.content, /"scripts"\s*:/u) ?? 1),
        }));
      }
    } catch {
      findings.push(finding({
        ruleId: "qa.configuration.invalid_package_json",
        category: "configuration",
        importance: "warning",
        title: "package.json no es JSON válido",
        description: "El manifiesto encontrado no pudo interpretarse como JSON estricto.",
        whyItMatters: "Las herramientas Node.js dependen de un manifiesto válido para interpretar scripts y dependencias declaradas.",
        recommendation: "Corrige la sintaxis JSON y vuelve a ejecutar el análisis.",
        evidence: evidenceFor(packageFile, 1),
      }));
    }
  }

  for (const file of files) {
    const keyLine = lineFor(file.content, PRIVATE_KEY_MARKER);
    if (keyLine !== null) {
      findings.push(finding({
        ruleId: "qa.security.private_key_material",
        category: "security",
        importance: "high",
        title: "Se detectó un marcador de clave privada",
        description: "El archivo contiene un encabezado PEM de clave privada. La evidencia se ha redactado para no exponer el material sensible.",
        whyItMatters: "Una clave privada versionada puede permitir acceso no autorizado si sigue siendo válida o se distribuyó fuera del control esperado.",
        recommendation: "Revoca y rota la clave si es real, elimínala del repositorio y usa un gestor de secretos adecuado.",
        evidence: evidenceFor(file, keyLine),
      }));
    }

    for (const evalCall of findDynamicEvalCalls(file)) {
      findings.push(finding({
        ruleId: "qa.security.dynamic_eval",
        category: "security",
        importance: "warning",
        title: "Se detectó una llamada a eval",
        description: "El análisis estático encontró una llamada a eval en el archivo indicado.",
        whyItMatters: "La ejecución dinámica puede amplificar el riesgo si recibe datos no confiables; este hallazgo no demuestra que exista una ruta explotable.",
        recommendation: "Sustituye eval por una alternativa con datos y operaciones permitidas explícitamente, o documenta el aislamiento aplicable.",
        evidence: evidenceFor(file, evalCall.startLine),
      }));
    }
  }

  const filesByPath = new Map(files.map((file) => [file.path, file]));
  for (const codeFile of codeIntelligence.analyzedFiles) {
    const source = filesByPath.get(codeFile.path);
    if (!source) continue;
    if (codeFile.status === "syntax_error") {
      findings.push(finding({
        ruleId: "qa.quality.syntax_error",
        category: "quality",
        importance: "warning",
        title: "El archivo tiene un error de sintaxis",
        description: "El parser estructural no pudo construir un árbol completo para este archivo inspeccionado.",
        whyItMatters: "El análisis posterior de símbolos y relaciones puede estar incompleto; no se infiere que el error se manifieste en producción.",
        recommendation: "Corrige la sintaxis señalada por las herramientas del lenguaje y vuelve a analizar la revisión.",
        evidence: evidenceFor(source, 1),
      }));
    }
    for (const relation of codeFile.relations) {
      if (codeFile.language !== "python" || relation.kind !== "calls") continue;
      if (relation.to === "eval" || relation.to === "exec") {
        findings.push(finding({
          ruleId: relation.to === "eval" ? "qa.security.python_eval" : "qa.security.python_exec",
          category: "security",
          importance: "warning",
          title: `Se detectó una llamada Python a ${relation.to}`,
          description: `El AST encontró una llamada directa a ${relation.to} en el archivo indicado. No demuestra que el argumento sea controlable por un atacante.`,
          whyItMatters: "La evaluación dinámica puede ejecutar texto como código si se combina con entradas no confiables.",
          recommendation: `Evita ${relation.to} sobre texto no confiable o documenta y valida explícitamente el aislamiento y los datos permitidos.`,
          evidence: evidenceFor(source, relation.startLine),
        }));
      }
      if (
        /^subprocess\.(?:run|call|check_call|check_output|Popen)$/u.test(relation.to) &&
        relation.callSafety?.shellTrue === true &&
        relation.callSafety.commandIsConstant === false
      ) {
        findings.push(finding({
          ruleId: "qa.security.python_shell_true_nonliteral",
          category: "security",
          importance: "warning",
          title: "subprocess usa shell=True con un comando no literal",
          description: "El AST observó shell=True y un primer argumento que no es un literal de cadena. No demuestra explotabilidad ni origen no confiable del valor.",
          whyItMatters: "Un comando no literal junto con un shell amplía la superficie de inyección cuando ese valor puede estar influido por entradas externas.",
          recommendation: "Evita shell=True; si es indispensable, usa una lista de argumentos y valida el origen y formato del comando antes de ejecutarlo.",
          evidence: evidenceFor(source, relation.startLine),
        }));
      }
    }
    for (const symbol of codeFile.symbols) {
      if (
        (symbol.kind === "function" || symbol.kind === "async_function" || symbol.kind === "method" || symbol.kind === "constructor") &&
        (symbol.cyclomaticComplexity ?? 0) >= 10
      ) {
        findings.push(finding({
          ruleId: "qa.quality.high_cyclomatic_complexity",
          category: "quality",
          importance: "warning",
          title: "Función con complejidad ciclomática alta",
          description: `${symbol.qualifiedName ?? symbol.name} tiene complejidad ciclomática ${symbol.cyclomaticComplexity} bajo el modelo sintáctico documentado (umbral 10).`,
          whyItMatters: "Más rutas sintácticas pueden hacer más difícil revisar y cubrir el comportamiento, pero no prueban un defecto.",
          recommendation: "Considera separar decisiones independientes y añadir pruebas para las rutas críticas antes de modificar el comportamiento.",
          evidence: evidenceFor(source, symbol.startLine),
        }));
      }
      if (
        codeFile.language === "csharp" &&
        (symbol.kind === "method" || symbol.kind === "constructor") &&
        symbol.endLine - symbol.startLine + 1 >= 80
      ) {
        findings.push(finding({
          ruleId: "qa.quality.csharp_long_method",
          category: "quality",
          importance: "warning",
          title: "Método C# extenso",
          description: `${symbol.qualifiedName ?? symbol.name} ocupa ${symbol.endLine - symbol.startLine + 1} líneas (umbral sintáctico 80). Esto es una métrica, no un defecto demostrado.`,
          whyItMatters: "Un método extenso puede dificultar revisión y cobertura de pruebas, pero su tamaño por sí solo no prueba un error.",
          recommendation: "Revisa si sus responsabilidades o decisiones pueden separarse sin modificar el comportamiento comprobado.",
          evidence: evidenceFor(source, symbol.startLine),
        }));
      }
    }
    if (codeFile.language !== "csharp") continue;
    for (const relation of codeFile.relations) {
      if (relation.kind === "sql_interpolated") {
        findings.push(finding({
          ruleId: "qa.security.csharp_sql_interpolation",
          category: "security",
          importance: "warning",
          title: "SQL construido mediante interpolación C#",
          description: "Roslyn observó una cadena interpolada pasada al constructor SqlCommand. Es un candidato verificable para revisión; el análisis no conoce el origen ni sanitización de cada valor.",
          whyItMatters: "La interpolación SQL puede producir inyección si incorpora entradas no confiables sin parametrización.",
          recommendation: "Prefiere parámetros de base de datos y confirma el origen de cada valor interpolado antes de clasificar el riesgo como explotable.",
          evidence: evidenceFor(source, relation.startLine),
        }));
      }
      if (
        relation.kind === "calls" &&
        /(?:^|\.)Process\.Start$/u.test(relation.to) &&
        relation.callSafety?.commandIsConstant === false
      ) {
        findings.push(finding({
          ruleId: "qa.security.csharp_process_start_nonliteral",
          category: "security",
          importance: "warning",
          title: "Process.Start recibe un argumento no literal",
          description: "Roslyn observó Process.Start con un primer argumento que no es un literal de cadena. Esto no demuestra que el valor sea controlable por un atacante.",
          whyItMatters: "La ejecución de procesos con argumentos dinámicos puede ampliar la superficie de inyección cuando dichos valores provienen de entradas no confiables.",
          recommendation: "Verifica el origen del argumento, aplica una lista permitida y evita construir comandos a partir de datos externos.",
          evidence: evidenceFor(source, relation.startLine),
        }));
      }
    }
  }

  const analysisIdentity = [
    QA_RULESET_VERSION,
    codeIntelligence.version,
    input.repositoryUrl,
    input.revision,
    ...files.map((file) => `${file.path}:${file.contentSha256}`),
  ].join("\n");

  return {
    analysisId: `qa-${hash(analysisIdentity).slice(0, 24)}`,
    rulesetVersion: QA_RULESET_VERSION,
    repositoryUrl: input.repositoryUrl,
    revision: input.revision,
    detectedStack: detectStack(files),
    inventory: input.inventory,
    inspectedFiles: files.map(({ path, contentSha256, byteLength }) => ({
      path,
      contentSha256,
      byteLength,
    })),
    checksPerformed,
    findings,
    codeIntelligence,
    limitations: [
      "El análisis inspecciona únicamente archivos de texto soportados y no ejecuta instalaciones, builds, linters ni pruebas del repositorio.",
      "El inventario de rutas puede detectar pruebas fuera de la muestra descargada; una ausencia en la muestra no permite afirmar que el repositorio no tenga pruebas.",
      "La ausencia de un hallazgo en estas reglas no demuestra que el proyecto esté libre de defectos o vulnerabilidades.",
      ...codeIntelligence.limitations,
    ],
    testExecution: {
      status: "not_executed",
      reason: "No se ejecuta código de repositorios importados sin un worker aislado y verificado.",
    },
  };
}
