import { expect, test } from "@playwright/test";

const email = requiredEnvironment("QA_BROWSER_E2E_EMAIL");
const password = requiredEnvironment("QA_BROWSER_E2E_PASSWORD");
const outsiderEmail = requiredEnvironment("QA_BROWSER_E2E_OUTSIDER_EMAIL");
const outsiderPassword = requiredEnvironment("QA_BROWSER_E2E_OUTSIDER_PASSWORD");
const workspaceName = requiredEnvironment("QA_BROWSER_E2E_WORKSPACE_NAME");
const primaryProjectName = requiredEnvironment("QA_BROWSER_E2E_PRIMARY_PROJECT_NAME");
const secondaryProjectName = requiredEnvironment("QA_BROWSER_E2E_SECONDARY_PROJECT_NAME");
const primaryProjectId = requiredEnvironment("QA_BROWSER_E2E_PRIMARY_PROJECT_ID");
const repositoryUrl = requiredEnvironment("QA_BROWSER_E2E_REPOSITORY_URL");
const baseUrl = requiredEnvironment("QA_BROWSER_E2E_URL");

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for the isolated Browser E2E runner.`);
  return value;
}

async function loginAs(page: import("@playwright/test").Page, userEmail: string, userPassword: string): Promise<void> {
  await page.goto("/qa");
  await expect(page).toHaveURL(/\/login$/u);
  await page.getByLabel("Correo electrónico").fill(userEmail);
  await page.getByLabel("Contraseña").fill(userPassword);
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page).toHaveURL(/\/qa$/u);
  await expect(page.getByRole("heading", { name: /entiende la calidad/i })).toBeVisible();
}

async function login(page: import("@playwright/test").Page): Promise<void> {
  await loginAs(page, email, password);
}

async function selectPrimaryProject(page: import("@playwright/test").Page): Promise<void> {
  const workspace = page.getByLabel("Workspace", { exact: true });
  const project = page.getByLabel("Proyecto", { exact: true });
  await expect(workspace).toBeEnabled();
  await workspace.selectOption({ label: workspaceName });
  await expect(project).toBeEnabled();
  await project.selectOption({ label: primaryProjectName });
}

function monitorConsole(page: import("@playwright/test").Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.name));
  return errors;
}

test("browser deterministic QA journey persists history, events, citations, pinning, retry and project isolation", async ({ page, browser }, testInfo) => {
  const consoleErrors = monitorConsole(page);
  await login(page);
  await selectPrimaryProject(page);

  await page.getByRole("button", { name: "Nuevo análisis" }).click();
  await page.getByLabel("Repositorio público de GitHub").fill(repositoryUrl);
  await page.getByRole("button", { name: "Importar y analizar" }).click();
  await expect(page.getByText("ANÁLISIS EN CURSO · EVENTOS DEL SERVIDOR")).toBeVisible();
  await expect(page.getByRole("heading", { name: /informe qa:/i })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("qa-browser-fixture").first()).toBeVisible();
  await expect(page.getByText(/archivos AST/u)).toBeVisible();

  await page.getByLabel("Pregunta sobre este informe persistido").fill("¿Qué funciones se identificaron?");
  await page.getByRole("button", { name: "Preguntar" }).click();
  await expect(page.getByText("Respuesta determinista a partir del informe persistido.")).toBeVisible();
  await expect(page.getByLabel("Referencias verificadas")).toContainText("src/orders.ts");

  await page.getByRole("button", { name: "Fijar conversación" }).click();
  await expect(page.getByRole("button", { name: "Quitar fijado" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Quitar fijado" })).toBeVisible();
  await expect(page.getByText("Respuesta determinista a partir del informe persistido.")).toBeVisible();
  await expect(page.getByLabel("Referencias verificadas")).toContainText("src/orders.ts");

  // A real failed job is rendered from the durable backend record, then a new
  // idempotency key allows a controlled retry with the explicit network fixture.
  await page.getByRole("button", { name: "Nuevo análisis" }).click();
  await page.getByLabel("Repositorio público de GitHub").fill("https://github.com/sentinelops-e2e/not-found");
  await page.getByRole("button", { name: "Importar y analizar" }).click();
  await expect(page.getByText("No se encontró el repositorio público indicado.")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Nuevo análisis" }).click();
  await page.getByLabel("Repositorio público de GitHub").fill(repositoryUrl);
  await page.getByRole("button", { name: "Importar y analizar" }).click();
  await expect(page.getByRole("heading", { name: /informe qa:/i })).toBeVisible({ timeout: 30_000 });

  await page.getByLabel("Proyecto", { exact: true }).selectOption({ label: secondaryProjectName });
  await expect(page.getByText("Aún no hay conversaciones guardadas para este proyecto.")).toBeVisible();
  await expect(page.getByText("qa-browser-fixture")).toHaveCount(0);

  for (const width of [375, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
    await page.getByRole("link", { name: "SentinelOps QA, inicio" }).focus();
    await page.keyboard.press("Tab");
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName ?? "")).not.toBe("A");
    await page.screenshot({ path: testInfo.outputPath(`qa-${width}.png`), fullPage: true });
  }
  expect(consoleErrors).toEqual([]);

  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  await anonymousPage.goto(new URL("/qa", baseUrl).toString());
  await expect(anonymousPage).toHaveURL(/\/login$/u);
  await anonymous.close();

  const outsider = await browser.newContext();
  const outsiderPage = await outsider.newPage();
  await loginAs(outsiderPage, outsiderEmail, outsiderPassword);
  const forbiddenStatus = await outsiderPage.evaluate(async (projectId) => {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/qa/conversations`, { cache: "no-store" });
    return response.status;
  }, primaryProjectId);
  expect(forbiddenStatus).toBe(404);
  await outsider.close();
});

test("browser presents an unavailable API state without exposing internals", async ({ page }) => {
  await page.route("**/api/workspaces", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "temporary" }),
    });
  });
  await login(page);
  await expect(page.getByText("No se pudieron cargar los workspaces autorizados.")).toBeVisible();
});

test("browser generative QA response keeps validated citations after reload", async ({ page }, testInfo) => {
  const consoleErrors = monitorConsole(page);
  await login(page);
  await selectPrimaryProject(page);
  await page.locator(".qa-history li button").first().click();
  await expect(page.getByLabel("Pregunta sobre este informe persistido")).toBeVisible();
  await page.getByLabel("Pregunta sobre este informe persistido").fill("¿Qué funciones se identificaron y qué límites tiene el análisis?");
  await page.getByRole("button", { name: "Preguntar" }).click();

  const generation = process.env.QA_BROWSER_E2E_EXPECT_GENERATION ?? "unavailable";
  if (generation === "used") {
    const accepted = page.getByText(/Interpretación local: qwen3\.5:4b/u);
    await expect(accepted).toBeVisible({ timeout: 110_000 });
    console.log("QA_BROWSER_E2E_GENERATION used");
  } else if (generation === "rejected") {
    await expect(page.getByText("La explicación local no cumplió el contrato de referencias; se conservó la respuesta determinista.")).toBeVisible({ timeout: 40_000 });
    console.log("QA_BROWSER_E2E_GENERATION rejected");
  } else {
    await expect(page.getByText("La explicación local no estuvo disponible; se conservó la respuesta determinista.")).toBeVisible({ timeout: 40_000 });
    console.log("QA_BROWSER_E2E_GENERATION unavailable");
  }
  await expect(page.getByLabel("Referencias verificadas").last()).toContainText("src/orders.ts");
  await page.reload();
  await expect(page.getByLabel("Referencias verificadas").last()).toContainText("src/orders.ts");
  await page.screenshot({ path: testInfo.outputPath("qa-generative.png"), fullPage: true });
  expect(consoleErrors).toEqual([]);
});
