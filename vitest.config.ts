import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    passWithNoTests: false,
    // Server tests share one test database and truncate it at the start of each file,
    // so test files must not run at the same time.
    fileParallelism: false,
    projects: [
      {
        test: {
          name: "unit",
          include: ["{apps/web,packages/*}/src/**/*.test.{ts,tsx}"],
        },
      },
      {
        test: {
          name: "server",
          include: ["apps/server/src/**/*.test.ts"],
          // Migrates the test database once, then truncates its tables before each file.
          globalSetup: ["apps/server/src/test/global-setup.ts"],
          setupFiles: ["apps/server/src/test/setup.ts"],
        },
      },
    ],
  },
});
