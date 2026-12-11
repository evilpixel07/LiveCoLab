import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createDb } from "./db.js";
import { TEST_APP_ORIGIN } from "./test/http.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db });
const productionApp = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, nodeEnv: "production" });

afterAll(async () => {
  await Promise.all([app.close(), productionApp.close()]);
  await db.$disconnect();
});

describe("security headers", () => {
  it("sends HSTS, nosniff, Referrer-Policy, and a strict CSP on every response", async () => {
    for (const url of ["/healthz", "/api/auth/csrf", "/api/does-not-exist"]) {
      const response = await app.inject({ method: "GET", url });

      expect(response.headers["strict-transport-security"], url).toMatch(/max-age=\d+/);
      expect(response.headers["x-content-type-options"], url).toBe("nosniff");
      expect(response.headers["referrer-policy"], url).toBe("no-referrer");
      const csp = String(response.headers["content-security-policy"]);
      for (const directive of [
        "default-src 'self'",
        "script-src 'self'",
        "script-src-attr 'none'",
        "style-src 'self'",
        "font-src 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        // Same-origin requests and the app's own Socket.IO WebSocket, nothing else.
        "connect-src 'self' wss://livecolab.test",
      ]) {
        expect(
          csp.split(";").map((part) => part.trim()),
          url,
        ).toContain(directive);
      }
      expect(csp, url).not.toContain("unsafe-inline");
      expect(csp, url).not.toContain("unsafe-eval");
      expect(csp, url).not.toContain("upgrade-insecure-requests");
    }
  });

  it("adds upgrade-insecure-requests in production", async () => {
    const response = await productionApp.inject({ method: "GET", url: "/healthz" });

    expect(String(response.headers["content-security-policy"])).toContain(
      "upgrade-insecure-requests",
    );
  });
});
