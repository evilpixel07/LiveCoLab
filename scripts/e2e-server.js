// Starts the built server for Playwright against the test database.
// Usage: node scripts/e2e-server.js <port>
// Applies all migrations to TEST_DATABASE_URL first, then runs apps/server/dist/index.js
// with DATABASE_URL set to the test database. The development database is never touched.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const rootDir = new URL("../", import.meta.url);
const serverDir = new URL("apps/server/", rootDir);
const serverEntry = fileURLToPath(new URL("dist/index.js", serverDir));
const prismaCli = fileURLToPath(new URL("node_modules/prisma/build/index.js", serverDir));

// Variables already set in the environment (CI) win over the repository-root .env.
const envFile = fileURLToPath(new URL(".env", rootDir));
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const port = process.argv[2];
if (port === undefined || !/^\d+$/.test(port)) {
  console.error("Usage: node scripts/e2e-server.js <port>");
  process.exit(1);
}
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? "";
if (testDatabaseUrl === "") {
  console.error("TEST_DATABASE_URL is not set. Add it to .env (see .env.example).");
  process.exit(1);
}
if (testDatabaseUrl === process.env.DATABASE_URL) {
  console.error("TEST_DATABASE_URL must point to a different database than DATABASE_URL.");
  process.exit(1);
}
if (!existsSync(serverEntry)) {
  console.error("The server build is missing. Run `pnpm build` first.");
  process.exit(1);
}

const env = {
  ...process.env,
  DATABASE_URL: testDatabaseUrl,
  NODE_ENV: "test",
  // The suite registers more accounts than the 5-per-hour production limit allows.
  TEST_REGISTER_LIMIT_PER_HOUR: "60",
  // The shared admin invites the other people of nearly every test.
  TEST_INVITE_LIMIT: "200",
  // e2e/api-source.spec.ts runs its mock weather and exchange-rate API on this port.
  TEST_API_ORIGIN: "http://127.0.0.1:3101",
  TEST_API_REFRESH_INTERVAL_MS: "0",
  HOST: "127.0.0.1",
  PORT: port,
  // Invite links must open on this test server, which Playwright reaches at this origin.
  APP_ORIGIN: `http://127.0.0.1:${port}`,
  // A small replay window, so a browser that missed three edits rejoins with a snapshot: the
  // two-browser spec covers recovery by snapshot as well as by replay.
  OP_RETENTION: "2",
};

const migrate = spawnSync(process.execPath, [prismaCli, "migrate", "deploy"], {
  cwd: serverDir,
  env,
  stdio: "inherit",
});
if (migrate.status !== 0) {
  console.error(`prisma migrate deploy failed for the test database (exit ${migrate.status}).`);
  process.exit(1);
}

const server = spawn(process.execPath, ["--enable-source-maps", serverEntry], {
  env,
  stdio: "inherit",
});
// Forward termination so Playwright's shutdown stops the server too.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.kill(signal));
}
server.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
