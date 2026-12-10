import { defineConfig, devices } from "@playwright/test";

// A fixed port away from the dev server (3000) so both can run at once.
const port = 3100;
const baseURL = `http://127.0.0.1:${port}`;
const isCI = process.env.CI !== undefined && process.env.CI !== "";

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  outputDir: "test-results",
  forbidOnly: isCI,
  retries: 0,
  // Tests share one test database, so run them one at a time.
  workers: 1,
  reporter: isCI
    ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
  },
  projects: [
    // Registers the shared signed-in account that the app-shell tests use.
    { name: "setup", testMatch: "auth.setup.ts", use: { ...devices["Desktop Chrome"] } },
    { name: "chromium", dependencies: ["setup"], use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: {
    // Starts the built server (run `pnpm build` first; `pnpm e2e` does) on the test database.
    command: `node ../scripts/e2e-server.js ${port}`,
    // /healthz answers 200 only once the server is up and the database responds.
    url: `${baseURL}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
