import { EMAIL_FIXTURES } from "@livecolab/shared/fixtures";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, getCsrf, injectWithCsrf } from "../test/http.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("email validation parity with the web app", () => {
  // The web test `validation.test.ts` runs the same fixtures through the client checks.
  it.each(EMAIL_FIXTURES)(
    "accepts $input only when the client does",
    async ({ input, accepted }) => {
      // No account exists, so an accepted email gets invalid credentials and a rejected one 400.
      const response = await injectWithCsrf(app, {
        method: "POST",
        url: "/api/auth/login",
        payload: { email: input, password: "a valid password" },
      });
      expect(response.statusCode).toBe(accepted === null ? 400 : 401);
      if (accepted === null) {
        expect(response.json<{ fields: Record<string, string> }>().fields.email).toEqual(
          expect.any(String),
        );
      }
    },
  );
});

describe("CSRF rejection codes the web app relies on", () => {
  it("reports a missing secret and an invalid token with their codes", async () => {
    const csrf = await getCsrf(app);
    const missingSecret = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { "x-csrf-token": csrf.token },
    });
    expect(missingSecret.statusCode).toBe(403);
    expect(missingSecret.json()).toMatchObject({ code: "FST_CSRF_MISSING_SECRET" });
    const invalidToken = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { "x-csrf-token": "not-a-token" },
      cookies: csrf.cookies,
    });
    expect(invalidToken.statusCode).toBe(403);
    expect(invalidToken.json()).toMatchObject({ code: "FST_CSRF_INVALID_TOKEN" });
  });
});
