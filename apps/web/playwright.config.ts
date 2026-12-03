import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 120_000,
  retries: 0,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  outputDir: process.env.QA_BROWSER_E2E_ARTIFACT_DIR ?? "test-results",
  reporter: [["list"]],
  use: {
    baseURL: process.env.QA_BROWSER_E2E_URL,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "off",
  },
});
