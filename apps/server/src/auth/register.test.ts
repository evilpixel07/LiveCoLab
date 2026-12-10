import argon2 from "argon2";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { DUPLICATE_EMAIL_MESSAGE } from "./routes.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { SESSION_COOKIE, hashSessionToken } from "./session.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const PASSWORD = "correct horse battery";

function register(body: unknown) {
  return injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: body as object,
  });
}

describe("POST /api/auth/register", () => {
  it("creates the user with an Argon2id hash and a session stored only as a token hash", async () => {
    const response = await register({
      email: "  Ada@Example.COM ",
      displayName: "Ada Lovelace",
      password: PASSWORD,
    });

    expect(response.statusCode).toBe(201);
    const body = response.json<{ user: { id: string; email: string; displayName: string } }>();
    expect(body.user).toEqual({
      id: expect.any(String),
      email: "ada@example.com",
      displayName: "Ada Lovelace",
    });
    expect(response.body).not.toContain(PASSWORD);

    const user = await db.user.findUniqueOrThrow({ where: { email: "ada@example.com" } });
    expect(user.id).toBe(body.user.id);
    expect(user.passwordHash.startsWith("$argon2id$")).toBe(true);
    expect(user.passwordHash).not.toBe(PASSWORD);
    expect(user.passwordHash).not.toContain(PASSWORD);
    expect(await argon2.verify(user.passwordHash, PASSWORD)).toBe(true);

    const cookie = response.cookies.find((c) => c.name === SESSION_COOKIE);
    expect(cookie).toBeDefined();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");
    const token = cookie?.value ?? "";
    expect(token.length).toBeGreaterThanOrEqual(43);

    const sessions = await db.session.findMany({ where: { userId: user.id } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.tokenHash).toBe(hashSessionToken(token));
    expect(sessions[0]?.tokenHash).not.toBe(token);
    expect(sessions[0]?.revokedAt).toBeNull();
    expect(sessions[0]?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("rejects a duplicate email (any case) with a generic message and no new user row", async () => {
    await register({ email: "grace@example.com", displayName: "Grace", password: PASSWORD });
    const usersBefore = await db.user.count();

    const response = await register({
      email: "GRACE@example.com",
      displayName: "Someone else",
      password: "another long password",
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "email_unavailable",
      fields: { email: DUPLICATE_EMAIL_MESSAGE },
    });
    expect(response.cookies).toHaveLength(0);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it("rejects a malformed email without creating a user row", async () => {
    const usersBefore = await db.user.count();

    const response = await register({
      email: "not-an-email",
      displayName: "Malformed",
      password: PASSWORD,
    });

    expect(response.statusCode).toBe(400);
    const body = response.json<{ error: string; fields: Record<string, string> }>();
    expect(body.error).toBe("invalid_input");
    expect(Object.keys(body.fields)).toEqual(["email"]);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it("rejects a 7-character password without creating a user row", async () => {
    const usersBefore = await db.user.count();

    const response = await register({
      email: "short@example.com",
      displayName: "Short",
      password: "1234567",
    });

    expect(response.statusCode).toBe(400);
    const body = response.json<{ error: string; fields: Record<string, string> }>();
    expect(body.fields).toEqual({ password: "Use at least 8 characters." });
    expect(await db.user.count({ where: { email: "short@example.com" } })).toBe(0);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it("rejects a 2-character display name without creating a user row", async () => {
    const usersBefore = await db.user.count();

    const response = await register({
      email: "tiny-name@example.com",
      displayName: " Al ",
      password: PASSWORD,
    });

    expect(response.statusCode).toBe(400);
    const body = response.json<{ error: string; fields: Record<string, string> }>();
    expect(body.fields).toEqual({ displayName: "Use a display name of at least 3 characters." });
    expect(await db.user.count({ where: { email: "tiny-name@example.com" } })).toBe(0);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it("rejects missing fields, wrong types, and extra fields without creating a user row", async () => {
    const usersBefore = await db.user.count();

    for (const body of [
      {},
      { email: 1, displayName: [], password: true },
      { email: "extra@example.com", displayName: "Extra", password: PASSWORD, role: "admin" },
    ]) {
      const response = await register(body);
      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string }>().error).toBe("invalid_input");
    }
    expect(await db.user.count()).toBe(usersBefore);
  });
});
