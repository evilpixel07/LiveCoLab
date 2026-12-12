import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { AUTH_RATE_LIMITS } from "./routes.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
// The default PROPOSAL limits: 5 failed sign-ins per minute per IP and email, 20 sign-ins per
// minute per IP, 5 registrations per hour per IP.
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db });

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

afterEach(() => {
  vi.useRealTimers();
});

const PASSWORD = "correct horse battery";
const EMAIL = "limited@example.com";

function login(remoteAddress: string, email: string, password: string) {
  return injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password },
    remoteAddress,
  });
}

function register(remoteAddress: string, email: string) {
  return injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: { email, displayName: "Limited", password: PASSWORD },
    remoteAddress,
  });
}

/** Moves only `Date` forward; timers and the database driver keep running normally. */
function advanceClock(ms: number) {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now + ms);
}

beforeAll(async () => {
  expect((await register("10.0.9.9", EMAIL)).statusCode).toBe(201);
});

describe("login rate limit", () => {
  it("uses the PROPOSAL limits by default", () => {
    expect(AUTH_RATE_LIMITS).toEqual({
      loginFailuresPerIpAndEmail: { max: 5, timeWindowMs: 60_000 },
      loginPerIp: { max: 20, timeWindowMs: 60_000 },
      registerPerIp: { max: 5, timeWindowMs: 3_600_000 },
    });
  });

  it("returns 429 on the 6th failed attempt per IP and email within a minute, then recovers", async () => {
    const ip = "10.0.1.1";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await login(ip, EMAIL, "wrong password");
      expect(response.statusCode, `attempt ${attempt}`).toBe(401);
    }

    // Blocked even with the right password, and before the password is checked.
    const blocked = await login(ip, EMAIL, PASSWORD);
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(blocked.cookies).toHaveLength(0);

    // The limit is per IP and email: another email from this IP, and this email from another IP,
    // still get a normal answer.
    expect((await login(ip, "someone-else@example.com", "wrong password")).statusCode).toBe(401);
    expect((await login("10.0.1.2", EMAIL, PASSWORD)).statusCode).toBe(200);

    advanceClock(61_000);
    expect((await login(ip, EMAIL, PASSWORD)).statusCode).toBe(200);
  });

  it("does not count successful sign-ins as failures", async () => {
    const ip = "10.0.2.1";
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await login(ip, EMAIL, "wrong password")).statusCode).toBe(401);
    }
    expect((await login(ip, EMAIL, PASSWORD)).statusCode).toBe(200);
    expect((await login(ip, EMAIL, "wrong password")).statusCode).toBe(401);
    expect((await login(ip, EMAIL, "wrong password")).statusCode).toBe(429);
  });

  it("returns 429 on the 21st sign-in attempt per IP within a minute, for any emails", async () => {
    const ip = "10.0.3.1";
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const response = await login(ip, `user${attempt}@example.com`, "wrong password");
      expect(response.statusCode, `attempt ${attempt}`).toBe(401);
    }
    expect((await login(ip, EMAIL, PASSWORD)).statusCode).toBe(429);
    expect((await login("10.0.3.2", EMAIL, PASSWORD)).statusCode).toBe(200);

    advanceClock(61_000);
    expect((await login(ip, EMAIL, PASSWORD)).statusCode).toBe(200);
  });
});

describe("registration rate limit", () => {
  it("returns 429 on the 6th registration per IP within an hour, without creating a user", async () => {
    const ip = "10.0.4.1";
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await register(ip, `reg${attempt}@example.com`)).statusCode).toBe(201);
    }
    const usersBefore = await db.user.count();

    const blocked = await register(ip, "reg6@example.com");

    expect(blocked.statusCode).toBe(429);
    expect(blocked.cookies).toHaveLength(0);
    expect(await db.user.count()).toBe(usersBefore);
    expect((await register("10.0.4.2", "reg6@example.com")).statusCode).toBe(201);

    advanceClock(3_601_000);
    expect((await register(ip, "reg7@example.com")).statusCode).toBe(201);
  });
});
describe("client IP behind a proxy", () => {
  // Two sign-ins per IP per minute, so the third attempt from one client IP gets 429.
  const limits = { ...AUTH_RATE_LIMITS, loginPerIp: { max: 2, timeWindowMs: 60_000 } };
  const PROXY = "10.10.0.1";

  async function attempts(proxied: FastifyInstance, forwardedFor: string[]) {
    const codes: number[] = [];
    for (const header of forwardedFor) {
      const response = await injectWithCsrf(proxied, {
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "nobody@example.com", password: "wrong password" },
        remoteAddress: PROXY,
        headers: { "x-forwarded-for": header },
      });
      codes.push(response.statusCode);
    }
    return codes;
  }

  it("with one trusted hop, uses the entry the proxy appended and ignores client-written ones", async () => {
    const proxied = await buildApp({
      appOrigin: TEST_APP_ORIGIN,
      db,
      authRateLimits: limits,
      trustProxyHops: 1,
    });
    try {
      // Different spoofed left-most entries do not give the same client a fresh limit.
      expect(
        await attempts(proxied, [
          "198.51.100.1, 203.0.113.5",
          "198.51.100.2, 203.0.113.5",
          "203.0.113.5",
        ]),
      ).toEqual([401, 401, 429]);
      // Another client behind the same proxy has its own limit.
      expect(await attempts(proxied, ["203.0.113.6"])).toEqual([401]);
    } finally {
      await proxied.close();
    }
  });

  it("without trusted hops, ignores X-Forwarded-For and limits by the peer address", async () => {
    const direct = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: limits });
    try {
      expect(await attempts(direct, ["203.0.113.7", "203.0.113.8", "203.0.113.9"])).toEqual([
        401, 401, 429,
      ]);
    } finally {
      await direct.close();
    }
  });
});
