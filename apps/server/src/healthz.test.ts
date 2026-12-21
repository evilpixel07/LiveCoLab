import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createDb } from "./db.js";
import { TEST_APP_ORIGIN } from "./test/http.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db });

// Nothing listens on port 1, so every connection attempt is refused.
const unreachableDb = createDb("postgresql://unreachable@127.0.0.1:1/unreachable");
const unreachableApp = await buildApp({ appOrigin: TEST_APP_ORIGIN, db: unreachableDb });

afterAll(async () => {
  await Promise.all([app.close(), unreachableApp.close()]);
  await Promise.all([db.$disconnect(), unreachableDb.$disconnect()]);
});

describe("GET /healthz", () => {
  it("returns 200 with ok: true and a request ID when the database answers", async () => {
    const response = await app.inject({ method: "GET", url: "/healthz" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it(
    "returns 503 within 5 s when every database connection is busy",
    { timeout: 15_000 },
    async () => {
      // Every connection of the pool, which has 10.
      const busy = Promise.all(
        Array.from({ length: 10 }, () => db.$queryRaw`SELECT pg_sleep(6)::text`),
      );
      // The pool itself would wait 10 s for a connection; the check gives up after 4 s.
      const started = performance.now();
      const response = await app.inject({ method: "GET", url: "/healthz" });
      const waited = performance.now() - started;
      expect(response.statusCode).toBe(503);
      expect(waited).toBeGreaterThanOrEqual(3_900);
      expect(waited).toBeLessThan(5_000);
      await busy;
    },
  );

  it(
    "returns 503 with ok: false when the database is unreachable",
    { timeout: 15_000 },
    async () => {
      const response = await unreachableApp.inject({ method: "GET", url: "/healthz" });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ ok: false });
    },
  );
});
