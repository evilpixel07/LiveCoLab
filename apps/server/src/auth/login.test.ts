import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { INVALID_CREDENTIALS } from "./routes.js";
import { SESSION_ABSOLUTE_TTL_MS, SESSION_COOKIE, hashSessionToken } from "./session.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const productionApp = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  nodeEnv: "production",
  authRateLimits: NO_AUTH_RATE_LIMITS,
});

afterAll(async () => {
  await Promise.all([app.close(), productionApp.close()]);
  await db.$disconnect();
});

const PASSWORD = "correct horse battery";

async function registerUser(email: string): Promise<string> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: { email, displayName: "Login Tester", password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ user: { id: string } }>().user.id;
}

function login(body: object, target = app) {
  return injectWithCsrf(target, { method: "POST", url: "/api/auth/login", payload: body });
}

function me(token: string) {
  return app.inject({ method: "GET", url: "/api/auth/me", cookies: { [SESSION_COOKIE]: token } });
}

function logout(token?: string) {
  return injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/logout",
    cookies: token === undefined ? {} : { [SESSION_COOKIE]: token },
  });
}

describe("POST /api/auth/login", () => {
  it("creates a session row and sets an HttpOnly, SameSite=Lax cookie holding only a random token", async () => {
    const userId = await registerUser("login@example.com");

    const before = Date.now();
    const response = await login({ email: " Login@Example.com ", password: PASSWORD });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      user: { id: userId, email: "login@example.com", displayName: "Login Tester" },
    });
    const cookie = response.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");
    expect(cookie?.path).toBe("/");
    expect(cookie?.secure).toBeUndefined();
    const token = cookie?.value ?? "";
    expect(token.length).toBeGreaterThanOrEqual(43);
    // The cookie ends at the 30-day absolute expiry.
    const cookieExpiry = cookie?.expires?.getTime() ?? 0;
    expect(cookieExpiry).toBeGreaterThanOrEqual(before + SESSION_ABSOLUTE_TTL_MS - 1000);
    expect(cookieExpiry).toBeLessThanOrEqual(Date.now() + SESSION_ABSOLUTE_TTL_MS);

    // Registration made one session and login another; the database holds only token hashes.
    const sessions = await db.session.findMany({ where: { userId } });
    expect(sessions).toHaveLength(2);
    const loginSession = sessions.find((s) => s.tokenHash === hashSessionToken(token));
    expect(loginSession).toBeDefined();
    expect(loginSession?.revokedAt).toBeNull();
    expect(sessions.some((s) => s.tokenHash === token)).toBe(false);

    expect((await me(token)).statusCode).toBe(200);
  });

  it("adds Secure to the cookie in production", async () => {
    await registerUser("secure@example.com");

    const response = await login(
      { email: "secure@example.com", password: PASSWORD },
      productionApp,
    );

    expect(response.statusCode).toBe(200);
    const cookie = response.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cookie?.secure).toBe(true);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");
  });

  it("returns the same generic error for an unknown email and a wrong password", async () => {
    await registerUser("known@example.com");
    const sessionsBefore = await db.session.count();

    const unknown = await login({ email: "nobody@example.com", password: PASSWORD });
    const wrong = await login({ email: "known@example.com", password: "not the password" });

    for (const response of [unknown, wrong]) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual(INVALID_CREDENTIALS);
      expect(response.cookies.filter((c) => c.name === SESSION_COOKIE)).toHaveLength(0);
    }
    expect(unknown.body).toBe(wrong.body);
    expect(await db.session.count()).toBe(sessionsBefore);
  });

  it("rejects missing, malformed, short, and extra fields without creating a session", async () => {
    const sessionsBefore = await db.session.count();

    for (const body of [
      {},
      { email: "a@example.com" },
      { email: 1, password: [] },
      { email: "not-an-email", password: PASSWORD },
      { email: "known@example.com", password: "1234567" },
    ]) {
      const response = await login(body);
      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string }>().error).toBe("invalid_input");
    }
    const extra = await login({ email: "known@example.com", password: PASSWORD, admin: true });
    expect(extra.statusCode).toBe(400);
    expect(await db.session.count()).toBe(sessionsBefore);
  });
});

describe("POST /api/auth/logout", () => {
  it("revokes only the current session and clears the cookie", async () => {
    const userId = await registerUser("logout@example.com");
    const first = cookieValue(
      await login({ email: "logout@example.com", password: PASSWORD }),
      SESSION_COOKIE,
    );
    const second = cookieValue(
      await login({ email: "logout@example.com", password: PASSWORD }),
      SESSION_COOKIE,
    );

    const response = await logout(first);

    expect(response.statusCode).toBe(204);
    const cleared = response.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cleared?.value).toBe("");
    expect(cleared?.expires?.getTime()).toBeLessThanOrEqual(Date.now());
    expect(cleared?.httpOnly).toBe(true);

    const revoked = await db.session.findUniqueOrThrow({
      where: { tokenHash: hashSessionToken(first) },
    });
    expect(revoked.userId).toBe(userId);
    expect(revoked.revokedAt).not.toBeNull();
    expect((await me(first)).statusCode).toBe(401);
    // The user's other session is untouched.
    expect((await me(second)).statusCode).toBe(200);
  });

  it("returns 401 and still clears the cookie without a valid session", async () => {
    for (const response of [await logout(), await logout("not-a-real-token")]) {
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: "unauthenticated" });
      expect(response.cookies.find((c) => c.name === SESSION_COOKIE)?.value).toBe("");
    }
  });

  it("rejects a body with fields", async () => {
    const token = cookieValue(
      await login({ email: "logout@example.com", password: PASSWORD }),
      SESSION_COOKIE,
    );

    const response = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/auth/logout",
      payload: { everywhere: true },
      cookies: { [SESSION_COOKIE]: token },
    });

    expect(response.statusCode).toBe(400);
    expect((await me(token)).statusCode).toBe(200);
  });
});
