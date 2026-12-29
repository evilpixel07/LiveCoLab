import { randomUUID } from "node:crypto";
import type { RouteOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { serializeRequest } from "../logging.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, getCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { buildWorld, call, type World } from "../test/world.js";

// What the server writes down and what it says when it fails (V-SEC-11-1, ARCHITECTURE.md
// section 7): no password, cookie, or token in the logs, and no inner detail in an answer.

const db = createDb(process.env.DATABASE_URL ?? "");
const lines: string[] = [];
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  logger: {
    // As in index.ts. Below it, the upload library writes request headers, cookies included.
    level: "info",
    serializers: { req: serializeRequest },
    stream: { write: (line: string) => void lines.push(line) },
  },
  onRoute: (route: RouteOptions) => {
    // Stands in for a failure nobody foresaw, on a route that exists.
    if (route.url === "/healthz" && route.method === "GET") {
      const handler = route.handler;
      route.handler = function (request, reply) {
        if (request.headers["x-fail"] !== undefined) {
          throw new Error("Invalid `db.user.create()` in D:/secret/path.ts");
        }
        return handler.call(this, request, reply);
      };
    }
  },
});
const url = await listen(app);
let world: World;

beforeAll(async () => {
  world = await buildWorld(app, db, "secrets");
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("the logs", () => {
  it("hold no password, session, CSRF token, or link token", async () => {
    const password = `pass-${randomUUID()}`;
    const email = `secrets-${randomUUID()}@example.com`;
    const csrf = await getCsrf(app);
    await call(app, null, "POST", "/api/auth/register", { email, displayName: "Sam", password });
    await call(app, null, "POST", "/api/auth/login", { email, password: `${password}-wrong` });
    await call(app, null, "POST", "/api/auth/login", `{"password":"${password}"`, {
      "content-type": "application/json",
    });
    await app.inject({ url: "/api/auth/me", cookies: csrf.cookies });
    for (const token of [world.inviteToken, world.linkToken]) {
      for (const path of [
        `/api/invites/${token}`,
        `/invite/${token}`,
        `/s/${token}`,
        `/embed/${token}`,
        `/api/public/${token}/chart`,
        `/api/public/${token}/nothing-here`,
        `/signin?next=${encodeURIComponent(`/invite/${token}`)}`,
      ]) {
        await app.inject({ url: path });
        await app.inject({ method: "POST", url: path });
      }
    }
    await app.inject({ url: "/healthz", headers: { "x-fail": "1" } });
    (await openSocket(url, { session: world.admin.session })).close();
    await openSocket(url, { session: "x".repeat(43) }).catch(() => undefined);

    expect(lines.length).toBeGreaterThan(30);
    const log = lines.join("");
    for (const [name, secret] of Object.entries({
      password,
      session: world.admin.session,
      csrf: csrf.token,
      "csrf secret": Object.values(csrf.cookies)[0] ?? "",
      "invite token": world.inviteToken,
      "link token": world.linkToken,
    })) {
      expect(secret.length, name).toBeGreaterThan(15);
      expect(
        lines.filter((line) => line.includes(secret)).map((line) => line.slice(0, 300)),
        name,
      ).toEqual([]);
    }
    expect(log).toContain("[redacted]");
  });
});

describe("an unexpected failure", () => {
  it("is logged in full and answered without its details, with the security headers", async () => {
    lines.length = 0;
    const response = await app.inject({ url: "/healthz", headers: { "x-fail": "1" } });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      statusCode: 500,
      error: "Internal Server Error",
      message: "Something went wrong on our side. Try again.",
    });
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(lines.join("")).toContain("D:/secret/path.ts");
  });
});
