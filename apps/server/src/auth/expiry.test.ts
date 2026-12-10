import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import {
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_COOKIE,
  SESSION_IDLE_TTL_MS,
  hashSessionToken,
} from "./session.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

afterEach(() => {
  vi.useRealTimers();
});

const PASSWORD = "correct horse battery";
const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL = "expiry@example.com";

beforeAll(async () => {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: { email: EMAIL, displayName: "Expiry", password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
});

/** Fakes only `Date`, so the database driver's timers keep running, and fixes the clock. */
function startClock(): number {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  return start;
}

async function login(): Promise<string> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: EMAIL, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return cookieValue(response, SESSION_COOKIE);
}

async function meStatus(token: string): Promise<number> {
  const response = await app.inject({
    method: "GET",
    url: "/api/auth/me",
    cookies: { [SESSION_COOKIE]: token },
  });
  return response.statusCode;
}

async function lastSeenAt(token: string): Promise<number> {
  const session = await db.session.findUniqueOrThrow({
    where: { tokenHash: hashSessionToken(token) },
  });
  return session.lastSeenAt.getTime();
}

describe("session expiry", () => {
  it("rejects a session idle for 7 days + 1 s, and activity slides the idle window", async () => {
    const start = startClock();
    const idle = await login();
    const active = await login();

    vi.setSystemTime(start + SESSION_IDLE_TTL_MS - 1000);
    expect(await meStatus(active)).toBe(200);

    vi.setSystemTime(start + SESSION_IDLE_TTL_MS + 1000);
    expect(await meStatus(idle)).toBe(401);
    // Used 2 s ago, so still valid although it was created more than 7 days ago.
    expect(await meStatus(active)).toBe(200);
  });

  it("rejects an active session 30 days + 1 s after sign-in", async () => {
    const start = startClock();
    const token = await login();

    for (const day of [6, 12, 18, 24]) {
      vi.setSystemTime(start + day * DAY_MS);
      expect(await meStatus(token), `day ${day}`).toBe(200);
    }
    vi.setSystemTime(start + SESSION_ABSOLUTE_TTL_MS - 1000);
    expect(await meStatus(token)).toBe(200);
    expect(await lastSeenAt(token)).toBe(start + SESSION_ABSOLUTE_TTL_MS - 1000);

    vi.setSystemTime(start + SESSION_ABSOLUTE_TTL_MS + 1000);
    expect(await meStatus(token)).toBe(401);
  });

  it("writes last_seen_at at most once a minute", async () => {
    const start = startClock();
    const token = await login();

    vi.setSystemTime(start + 30_000);
    expect(await meStatus(token)).toBe(200);
    expect(await lastSeenAt(token)).toBe(start);

    vi.setSystemTime(start + 61_000);
    expect(await meStatus(token)).toBe(200);
    expect(await lastSeenAt(token)).toBe(start + 61_000);
  });

  it("rejects logout with an expired session", async () => {
    const start = startClock();
    const token = await login();

    vi.setSystemTime(start + SESSION_IDLE_TTL_MS + 1000);
    const response = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/auth/logout",
      cookies: { [SESSION_COOKIE]: token },
    });

    expect(response.statusCode).toBe(401);
  });
});
