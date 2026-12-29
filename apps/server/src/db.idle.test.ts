import { afterAll, expect, it } from "vitest";
import { createDb } from "./db.js";

// A hosted database may sleep when nobody uses it, and closes every connection as it does (Neon's
// free plan, PRD D72).

const db = createDb(process.env.DATABASE_URL ?? "");
const other = createDb(process.env.DATABASE_URL ?? "");

afterAll(async () => {
  await Promise.all([db.$disconnect(), other.$disconnect()]);
});

it("goes on with new connections after the database closed the idle ones", async () => {
  const backend = async () => {
    const [row] = await db.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    return row?.pid ?? 0;
  };
  const before = await backend();
  await other.$queryRaw`SELECT pg_terminate_backend(${before}::int)`;
  // The closing reaches the idle connection; unhandled, it would end the process.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const after = await backend();
  expect(after).toBeGreaterThan(0);
  expect(after).not.toBe(before);
});
