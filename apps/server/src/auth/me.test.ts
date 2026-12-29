import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { SESSION_COOKIE, hashSessionToken } from "./session.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

/** Registers a user through the API and returns the raw session token from the cookie. */
async function registerAndGetToken(email: string): Promise<string> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: { email, displayName: "Me Tester", password: "a long enough password" },
  });
  expect(response.statusCode).toBe(201);
  return cookieValue(response, SESSION_COOKIE);
}

function me(token?: string) {
  return app.inject({
    method: "GET",
    url: "/api/auth/me",
    cookies: token === undefined ? {} : { [SESSION_COOKIE]: token },
  });
}

describe("GET /api/auth/me", () => {
  it("returns the user for a valid session", async () => {
    const token = await registerAndGetToken("me@example.com");

    const response = await me(token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      user: {
        id: expect.any(String),
        email: "me@example.com",
        displayName: "Me Tester",
        guestExpiresAt: null,
      },
      memberships: [],
    });
  });

  it("includes each workspace membership with its role", async () => {
    const token = await registerAndGetToken("member@example.com");
    const created = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/workspaces",
      payload: { name: "My team" },
      cookies: { [SESSION_COOKIE]: token },
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json<{ workspace: { id: string } }>().workspace;
    expect((await me(token)).json<{ memberships: unknown }>().memberships).toEqual([
      { role: "admin", workspace: { id, name: "My team" } },
    ]);
  });

  it("returns 401 without a session cookie or with an unknown token", async () => {
    for (const response of [await me(), await me("not-a-real-token")]) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "unauthenticated" });
    }
  });

  it("returns 401 for a revoked or expired session", async () => {
    const revoked = await registerAndGetToken("revoked@example.com");
    await db.session.update({
      where: { tokenHash: hashSessionToken(revoked) },
      data: { revokedAt: new Date() },
    });
    const expired = await registerAndGetToken("expired@example.com");
    await db.session.update({
      where: { tokenHash: hashSessionToken(expired) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    expect((await me(revoked)).statusCode).toBe(401);
    expect((await me(expired)).statusCode).toBe(401);
  });
});
