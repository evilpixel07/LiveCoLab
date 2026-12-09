import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Loads the repository-root .env (variables already set win) and returns TEST_DATABASE_URL.
 * Tests use only this database, never the development DATABASE_URL.
 */
export function loadTestDatabaseUrl(): string {
  const envFile = fileURLToPath(new URL("../../../../.env", import.meta.url));
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
  const url = process.env.TEST_DATABASE_URL;
  if (url === undefined || url === "") {
    throw new Error("TEST_DATABASE_URL is not set. Add it to .env (see .env.example).");
  }
  return url;
}
