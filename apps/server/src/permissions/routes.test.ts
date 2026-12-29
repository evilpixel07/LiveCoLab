import { randomUUID } from "node:crypto";
import { PERMISSION_ACTIONS } from "@livecolab/shared";
import type { RouteOptions } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { SOCKET_EVENT_ACCESS } from "../socket/events.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { guardActionOf } from "./declare.js";

// The route and event registry (V-AUTH-06-1): every HTTP route and client event declares how it
// is authorized, either a permission action checked with `can()` or an explicit "public" or
// "self", and the declarations match the permission matrix (ARCHITECTURE.md section 6.2).

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");

interface RegisteredRoute {
  route: string;
  /** The action the permission guard on the route checks, if it has the guard. */
  action: string | undefined;
  /** The route's own declaration, for routes without the guard. */
  access: string | undefined;
}

const routes: RegisteredRoute[] = [];
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  onRoute: (route: RouteOptions) => {
    for (const method of [route.method].flat()) {
      routes.push({
        route: `${method} ${route.url}`,
        action: guardActionOf(route.preHandler),
        access: route.config?.access,
      });
    }
  },
});
const url = await listen(app);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

/** Every route and its declaration. A new route fails here until it is added with one. */
const EXPECTED: Record<string, string> = {
  "GET /healthz": "public",
  "GET /api/auth/csrf": "public",
  "POST /api/auth/register": "public",
  "POST /api/demo": "public",
  "POST /api/auth/login": "public",
  "POST /api/auth/logout": "self",
  "GET /api/auth/me": "self",
  "GET /api/workspaces": "self",
  "POST /api/workspaces": "self",
  "GET /api/workspaces/:id": "workspace.read",
  "PATCH /api/workspaces/:id": "workspace.manage",
  "GET /api/workspaces/:id/members": "workspace.read",
  "PATCH /api/workspaces/:id/members/:userId": "member.manage",
  "DELETE /api/workspaces/:id/members/:userId": "member.manage",
  "POST /api/workspaces/:id/invites": "member.manage",
  "GET /api/workspaces/:id/invites": "member.manage",
  "DELETE /api/invites/:inviteId": "member.manage",
  "GET /api/invites/:token": "self",
  "GET /api/public/:token/chart": "public",
  "POST /api/invites/:token/accept": "self",
  "GET /api/workspaces/:id/chat": "chat.read",
  "GET /api/workspaces/:id/charts": "workspace.read",
  "POST /api/workspaces/:id/charts": "chart.create",
  "GET /api/charts/:id": "chart.view",
  "PATCH /api/charts/:id": "chart.edit",
  "GET /api/charts/:id/comparison": "chart.view",
  "GET /api/charts/:id/annotations": "chart.view",
  "POST /api/charts/:id/annotations": "annotation.create",
  "GET /api/charts/:id/versions": "chart.view",
  "GET /api/charts/:id/versions/:n": "chart.view",
  "POST /api/charts/:id/versions": "version.saveNamed",
  "GET /api/charts/:id/versions/:n/restore": "version.restore",
  "POST /api/charts/:id/versions/:n/restore": "version.restore",
  "PATCH /api/annotations/:id": "annotation.resolve",
  "DELETE /api/annotations/:id": "annotation.resolve",
  "POST /api/annotations/:id/comments": "comment.create",
  "PATCH /api/comments/:id": "comment.editOwn",
  "DELETE /api/comments/:id": "comment.deleteOwn",
  "GET /api/charts/:id/access": "chart.manageAccess",
  "PUT /api/charts/:id/access": "chart.manageAccess",
  "GET /api/charts/:id/share-links": "share.manage",
  "POST /api/charts/:id/share-links": "share.manage",
  "PATCH /api/share-links/:linkId": "share.manage",
  "DELETE /api/share-links/:linkId": "share.manage",
  "GET /embed/:token": "public",
  "GET /api/datasets/:id": "dataset.read",
  "GET /api/datasets/:id/rows": "dataset.read",
  "PUT /api/datasets/:id/pipeline": "dataset.pipeline",
  "GET /api/workspaces/:id/datasets": "dataset.read",
  "POST /api/workspaces/:id/datasets/uploads": "dataset.import",
  "POST /api/uploads/:uploadId/confirm": "dataset.import",
  "POST /api/workspaces/:id/api-sources": "apiSource.create",
  "POST /api/api-sources/:datasetId/refresh": "apiSource.refresh",
  "POST /api/datasets/:id/duplicate": "dataset.duplicate",
};

/**
 * Routes with a path parameter that is not a resource ID: the invite or link token the caller
 * holds. A link's token is checked with `can()` in `openShareLink`.
 * Every other route with a path parameter must load its resource through the permission guard.
 */
const TOKEN_ROUTES = new Set([
  "GET /api/invites/:token",
  "POST /api/invites/:token/accept",
  "GET /api/public/:token/chart",
  // The page only; it opens the chart through the route above.
  "GET /embed/:token",
]);

// Fastify also registers a HEAD route for each GET, with the same options and hooks.
const declared = () => routes.filter(({ route }) => !route.startsWith("HEAD "));

function declaration({ action, access }: RegisteredRoute): string | undefined {
  return action ?? access;
}

describe("the HTTP route registry", () => {
  it("has a declaration for every route, and exactly the expected one", () => {
    for (const route of declared()) {
      // Never both: a guarded route's action is its declaration.
      expect(route.action === undefined || route.access === undefined, route.route).toBe(true);
    }
    expect(
      Object.fromEntries(declared().map((route) => [route.route, declaration(route)])),
    ).toEqual(EXPECTED);
    for (const action of Object.values(EXPECTED)) {
      expect([...PERMISSION_ACTIONS, "public", "self"]).toContain(action);
    }
  });

  it("puts the permission guard itself on every route with a path parameter but a token", () => {
    const withParams = declared().filter(({ route }) => route.includes("/:"));
    expect(withParams.length).toBeGreaterThan(10);
    for (const route of withParams) {
      if (TOKEN_ROUTES.has(route.route)) continue;
      expect(route.action, route.route).toBeDefined();
    }
  });

  it("gives each HEAD route its GET route's declaration", () => {
    for (const head of routes.filter(({ route }) => route.startsWith("HEAD "))) {
      const path = head.route.replace(/^HEAD /, "GET ").replace(/\/$/, "");
      const get = routes.find(({ route }) => route.replace(/\/$/, "") === path);
      expect(get, head.route).toBeDefined();
      expect(declaration(head), head.route).toBe(get && declaration(get));
    }
  });

  it("answers 401 without a session on every self route", async () => {
    const token = "x".repeat(43);
    const requests = [
      { method: "GET", url: "/api/auth/me" },
      { method: "GET", url: "/api/workspaces" },
      { method: "POST", url: "/api/workspaces", payload: { name: "Nobody's" } },
      { method: "GET", url: `/api/invites/${token}` },
      { method: "POST", url: `/api/invites/${token}/accept`, payload: {} },
    ] as const;
    for (const request of requests) {
      const response =
        request.method === "GET"
          ? await app.inject({ method: request.method, url: request.url })
          : await injectWithCsrf(app, request);
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(401);
    }
  });
});

describe("the socket event registry", () => {
  it("declares a permission for every event the server listens to, and nothing more", async () => {
    const register = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email: `registry-${randomUUID()}@example.com`,
        displayName: "Registry tester",
        password: "a long enough password",
      },
    });
    const session = cookieValue(register, SESSION_COOKIE);
    const client = await openSocket(url, { session });
    try {
      const server = app.io.of("/").sockets.get(client.id ?? "");
      expect(server).toBeDefined();
      // Socket.IO itself adds a no-op "error" listener to every socket; "disconnect" is its own
      // event, which tells the charts the socket was on that it left.
      const listened = (server?.eventNames() ?? [])
        .map(String)
        .filter((name) => name !== "error" && name !== "disconnect")
        .sort();
      expect(listened).toEqual(Object.keys(SOCKET_EVENT_ACCESS).sort());
      expect(SOCKET_EVENT_ACCESS).toEqual({
        "chart:join": "chart.view",
        "chart:leave": "self",
        "op:submit": "chart.edit",
        "annotation:create": "annotation.create",
        "annotation:update": "annotation.resolve",
        "annotation:delete": "annotation.resolve",
        "comment:create": "comment.create",
        "comment:update": "comment.editOwn",
        "comment:delete": "comment.deleteOwn",
        "presence:cursor": "presence.cursor",
        "chat:join": "chat.read",
        "chat:send": "chat.send",
      });
    } finally {
      client.close();
    }
  });
});
