import { afterAll, describe, expect, it } from "vitest";
import { createDb } from "./db.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL.
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? "";
const db = createDb(process.env.DATABASE_URL ?? "");

afterAll(async () => {
  await db.$disconnect();
});

describe("database", () => {
  it("connects to the test database and runs a query", async () => {
    const rows = await db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
    const expectedName = decodeURIComponent(new URL(testDatabaseUrl).pathname.slice(1));
    expect(rows).toEqual([{ name: expectedName }]);
  });

  it("has the migrations applied", async () => {
    const rows = await db.$queryRaw<{ applied: number }[]>`
      SELECT count(*)::int AS applied FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
    expect(rows[0]?.applied).toBeGreaterThanOrEqual(1);
  });
});
