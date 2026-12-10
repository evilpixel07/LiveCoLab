import { randomUUID } from "node:crypto";
import type { InjectOptions, RouteOptions } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { MUTATION_METHODS, buildApp } from "../app.js";
import { createDb } from "../db.js";
import {
  NO_AUTH_RATE_LIMITS,
  TEST_APP_ORIGIN,
  cookieValue,
  getCsrf,
  injectWithCsrf,
} from "../test/http.js";
import { SESSION_COOKIE } from "./session.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");

// Every route the app registers, collected from Fastify's route registry.
const routes: { method: string; url: string }[] = [];
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  onRoute: (route: RouteOptions) => {
    for (const method of [route.method].flat()) routes.push({ method, url: route.url });
  },
});
await app.ready();
const mutationRoutes = routes.filter((route) => MUTATION_METHODS.has(route.method));

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const PASSWORD = "correct horse battery";
const EMAIL = "csrf@example.com";

/** Bodies that would succeed with a valid token, so a missing check would show up as a change. */
const validBodies: Record<string, object> = {
  "POST /api/auth/register": {
    email: "new-user@example.com",
    displayName: "New",
    password: PASSWORD,
  },
  "POST /api/auth/login": { email: EMAIL, password: PASSWORD },
  "POST /api/workspaces": { name: "Created without a token" },
  "POST /api/workspaces/": { name: "Created without a token" },
  "PATCH /api/workspaces/:id": { name: "Renamed without a token" },
  "POST /api/workspaces/:id/invites": { role: "editor" },
};

/** Everything a mutation could change. Grows with the schema. */
async function snapshot() {
  const [users, sessions, workspaces, memberships, invites] = await Promise.all([
    db.user.findMany({ orderBy: { id: "asc" } }),
    db.session.findMany({ orderBy: { id: "asc" } }),
    db.workspace.findMany({ orderBy: { id: "asc" } }),
    db.membership.findMany({ orderBy: { id: "asc" } }),
    db.invite.findMany({ orderBy: { id: "asc" } }),
  ]);
  return { users, sessions, workspaces, memberships, invites };
}

describe("GET /api/auth/csrf", () => {
  it("returns a token and sets the secret in an HttpOnly, SameSite=Strict cookie", async () => {
    const response = await app.inject({ method: "GET", url: "/api/auth/csrf" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json<{ token: string }>().token).toEqual(expect.any(String));
    const secret = response.cookies.find((c) => c.name === "livecolab_csrf");
    expect(secret?.httpOnly).toBe(true);
    expect(secret?.sameSite).toBe("Strict");
    expect(secret?.path).toBe("/");
  });
});

describe("CSRF protection on state-changing routes", () => {
  it("finds the auth mutation routes in the route registry", () => {
    expect(mutationRoutes.map((r) => `${r.method} ${r.url}`)).toEqual(
      expect.arrayContaining([
        "POST /api/auth/register",
        "POST /api/auth/login",
        "POST /api/auth/logout",
        "POST /api/workspaces",
        "PATCH /api/workspaces/:id",
        "POST /api/workspaces/:id/invites",
        "DELETE /api/invites/:inviteId",
        "POST /api/invites/:token/accept",
      ]),
    );
  });

  it("accepts a request with a valid token", async () => {
    const response = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/auth/register",
      payload: { email: EMAIL, displayName: "Signed in", password: PASSWORD },
    });
    expect(response.statusCode).toBe(201);
  });

  it("rejects every POST, PUT, PATCH, and DELETE route without a valid token, with no change", async () => {
    // A signed-in user, so routes that need a session would otherwise act.
    const session = cookieValue(
      await injectWithCsrf(app, {
        method: "POST",
        url: "/api/auth/login",
        payload: { email: EMAIL, password: PASSWORD },
      }),
      SESSION_COOKIE,
    );
    // A workspace the user administers, so `:id` routes would otherwise act on it.
    const created = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/workspaces",
      payload: { name: "Owned" },
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(created.statusCode).toBe(201);
    const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
    const own = await getCsrf(app);
    const other = await getCsrf(app);

    const attempts: { name: string; token?: string; cookies: Record<string, string> }[] = [
      { name: "no token and no secret", cookies: {} },
      { name: "no token", cookies: own.cookies },
      { name: "wrong token", token: "not-a-token", cookies: own.cookies },
      { name: "token for another secret", token: other.token, cookies: own.cookies },
      { name: "token without its secret", token: own.token, cookies: {} },
    ];

    expect(mutationRoutes.length).toBeGreaterThan(0);
    for (const route of mutationRoutes) {
      const url = route.url.startsWith("/api/workspaces/:id")
        ? route.url.replace(":id", workspaceId)
        : route.url.replace(/:[^/]+/g, randomUUID());
      for (const attempt of attempts) {
        const before = await snapshot();
        const response = await app.inject({
          method: route.method as InjectOptions["method"],
          url,
          payload: validBodies[`${route.method} ${route.url}`] ?? {},
          headers: attempt.token === undefined ? {} : { "x-csrf-token": attempt.token },
          cookies: { ...attempt.cookies, [SESSION_COOKIE]: session },
        });

        const label = `${route.method} ${route.url} with ${attempt.name}`;
        expect(response.statusCode, label).toBe(403);
        expect(response.cookies, label).toHaveLength(0);
        expect(await snapshot(), label).toEqual(before);
      }
    }
  });
});
