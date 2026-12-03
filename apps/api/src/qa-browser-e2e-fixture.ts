/**
 * Explicit network-layer fixture for the isolated Browser E2E runner.
 *
 * It is intentionally unavailable outside NODE_ENV=test and cannot be selected
 * by the normal product server. The importer still exercises its real GitHub
 * URL parsing, inventory, bounded content selection and static analysis paths.
 */
const FIXTURE_OWNER = "sentinelops-e2e";
const FIXTURE_REPOSITORY = "qa-browser-fixture";
const FIXTURE_ROOT = `/repos/${FIXTURE_OWNER}/${FIXTURE_REPOSITORY}`;

const fixtureFiles: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "qa-browser-fixture",
    private: true,
    scripts: { test: "node --test" },
    dependencies: { typescript: "5.9.3" },
  }),
  "README.md": "# QA browser fixture\n\nA bounded TypeScript order-processing service used only by SentinelOps Browser E2E.\n",
  "src/orders.ts": [
    "export interface Order { id: string; total: number; }",
    "",
    "export async function createOrder(order: Order): Promise<string> {",
    "  if (!order.id) throw new Error('missing id');",
    "  let attempts = 0;",
    "  while (attempts < 2) {",
    "    attempts += 1;",
    "    if (order.total >= 0) return `created:${order.id}`;",
    "  }",
    "  return 'rejected';",
    "}",
  ].join("\n"),
  "tests/orders.test.ts": "import { createOrder } from '../src/orders';\nvoid createOrder({ id: 'fixture', total: 0 });\n",
};

function json(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: {
      "x-ratelimit-remaining": "5000",
      "x-ratelimit-reset": "0",
    },
  });
}

function encodedFile(path: string): Response {
  const content = fixtureFiles[path];
  return content === undefined
    ? new Response("not found", { status: 404 })
    : json({ encoding: "base64", content: Buffer.from(content, "utf8").toString("base64") });
}

/** Return the fixture only for the intentionally isolated browser test server. */
export function browserE2eGithubFixtureFetch(env: NodeJS.ProcessEnv): typeof fetch | undefined {
  if (env.NODE_ENV !== "test" || env.QA_BROWSER_E2E_FIXTURE !== "true") {
    return undefined;
  }
  return async (input) => {
    // The worker emits real durable events between upstream operations. A small
    // fixture transport delay keeps those events observable to the browser
    // without manufacturing client-side progress.
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 120));
    const url = new URL(String(input));
    if (url.origin !== "https://api.github.com") return new Response("not found", { status: 404 });
    if (url.pathname === FIXTURE_ROOT) {
      return json({ private: false, default_branch: "main" });
    }
    if (url.pathname === `${FIXTURE_ROOT}/git/trees/main`) {
      return json({
        sha: "qa-browser-fixture-revision-v1",
        truncated: false,
        tree: Object.entries(fixtureFiles).map(([path, content]) => ({
          path,
          type: "blob",
          size: Buffer.byteLength(content, "utf8"),
        })),
      });
    }
    const prefix = `${FIXTURE_ROOT}/contents/`;
    if (!url.pathname.startsWith(prefix)) return new Response("not found", { status: 404 });
    return encodedFile(decodeURIComponent(url.pathname.slice(prefix.length)));
  };
}

export const QA_BROWSER_E2E_FIXTURE_REPOSITORY =
  `https://github.com/${FIXTURE_OWNER}/${FIXTURE_REPOSITORY}`;
