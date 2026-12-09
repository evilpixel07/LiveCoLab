// Runs once before the server tests: applies all migrations to the test database.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadTestDatabaseUrl } from "./env.js";

export default function setup(): void {
  const testDatabaseUrl = loadTestDatabaseUrl();
  if (testDatabaseUrl === process.env.DATABASE_URL) {
    throw new Error("TEST_DATABASE_URL must point to a different database than DATABASE_URL.");
  }

  const serverDir = new URL("../../", import.meta.url);
  const prismaCli = fileURLToPath(new URL("node_modules/prisma/build/index.js", serverDir));
  // prisma.config.ts reads DATABASE_URL, so point it at the test database for this command only.
  const result = spawnSync(process.execPath, [prismaCli, "migrate", "deploy"], {
    cwd: serverDir,
    env: { ...process.env, DATABASE_URL: testDatabaseUrl },
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error(`prisma migrate deploy failed for the test database (exit ${result.status}).`);
  }
}
