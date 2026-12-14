import { randomUUID } from "node:crypto";
import type { RouteOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");

// Every route the app registers, with whether it has a preHandler.
const routes: { route: string; guarded: boolean }[] = [];
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  onRoute: (route: RouteOptions) => {
    for (const method of [route.method].flat()) {
      routes.push({ route: `${method} ${route.url}`, guarded: route.preHandler !== undefined });
    }
  },
});
await app.ready();

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

interface Account {
  id: string;
  session: string;
}

async function register(label: string): Promise<Account> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `${label}-${randomUUID()}@example.com`,
      displayName: `${label} tester`,
      password: "a long enough password",
    },
  });
  expect(response.statusCode).toBe(201);
  return {
    id: response.json<{ user: { id: string } }>().user.id,
    session: cookieValue(response, SESSION_COOKIE),
  };
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

function call(account: Account | null, method: Method, url: string, payload?: object) {
  const cookies: Record<string, string> =
    account === null ? {} : { [SESSION_COOKIE]: account.session };
  if (method === "GET") return app.inject({ method, url, cookies });
  return injectWithCsrf(app, { method, url, cookies, ...(payload && { payload }) });
}

async function createWorkspace(account: Account, name: string): Promise<string> {
  const response = await call(account, "POST", "/api/workspaces", { name });
  expect(response.statusCode).toBe(201);
  return response.json<{ workspace: { id: string } }>().workspace.id;
}

async function createInvite(account: Account, workspaceId: string): Promise<string> {
  const response = await call(account, "POST", `/api/workspaces/${workspaceId}/invites`, {
    role: "editor",
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ invite: { id: string } }>().invite.id;
}

interface ResourceRequest {
  method: Method;
  url: string;
  payload?: object;
}

/** Every resource route, with a body that would succeed for an admin of that workspace. */
function resourceRequests(
  workspaceId: string,
  inviteId: string,
  chartId: string,
  datasetId: string,
): ResourceRequest[] {
  return [
    { method: "GET", url: `/api/workspaces/${workspaceId}` },
    { method: "GET", url: `/api/workspaces/${workspaceId}/charts` },
    { method: "POST", url: `/api/workspaces/${workspaceId}/charts`, payload: { type: "bar" } },
    { method: "GET", url: `/api/charts/${chartId}` },
    { method: "GET", url: `/api/charts/${chartId}/access` },
    {
      method: "PUT",
      url: `/api/charts/${chartId}/access`,
      payload: { restricted: true, overrides: [] },
    },
    { method: "GET", url: `/api/datasets/${datasetId}` },
    { method: "PATCH", url: `/api/workspaces/${workspaceId}`, payload: { name: "Taken over" } },
    { method: "GET", url: `/api/workspaces/${workspaceId}/members` },
    { method: "POST", url: `/api/workspaces/${workspaceId}/invites`, payload: { role: "admin" } },
    { method: "GET", url: `/api/workspaces/${workspaceId}/invites` },
    { method: "DELETE", url: `/api/invites/${inviteId}` },
  ];
}

/** What a request could change in workspace B. */
async function snapshot(workspaceId: string) {
  const [workspace, memberships, invites, charts, datasets, chartAccess] = await Promise.all([
    db.workspace.findUnique({ where: { id: workspaceId } }),
    db.membership.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
    db.invite.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
    db.chart.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
    db.dataset.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
    db.chartAccess.findMany({
      where: { chart: { workspaceId } },
      orderBy: [{ chartId: "asc" }, { userId: "asc" }],
    }),
  ]);
  return { workspace, memberships, invites, charts, datasets, chartAccess };
}

let ada: Account;
let bea: Account;
let workspaceA: string;
let workspaceB: string;
let inviteB: string;
let chartB: string;
let datasetB: string;

async function datasetOf(chartId: string): Promise<string> {
  return (await db.chart.findUniqueOrThrow({ where: { id: chartId } })).datasetId;
}

async function createChart(account: Account, workspaceId: string): Promise<string> {
  const response = await call(account, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ chart: { id: string } }>().chart.id;
}

// After the setup file's beforeAll has emptied the tables.
beforeAll(async () => {
  ada = await register("ada-a");
  bea = await register("bea-b");
  workspaceA = await createWorkspace(ada, "Workspace A");
  workspaceB = await createWorkspace(bea, "Workspace B");
  inviteB = await createInvite(bea, workspaceB);
  chartB = await createChart(bea, workspaceB);
  datasetB = await datasetOf(chartB);
});

describe("the permission guard", () => {
  it("guards every route that names a workspace, an invite, or a chart by ID", () => {
    // Fastify also registers a HEAD route for each GET, with the same hooks.
    const resourceRoutes = routes.filter(
      ({ route }) => /:(id|inviteId)\b/.test(route) && !route.startsWith("HEAD "),
    );
    expect(resourceRoutes.map(({ route }) => route).sort()).toEqual(
      [
        "DELETE /api/invites/:inviteId",
        "GET /api/charts/:id",
        "GET /api/charts/:id/access",
        "PUT /api/charts/:id/access",
        "GET /api/datasets/:id",
        "GET /api/workspaces/:id",
        "GET /api/workspaces/:id/charts",
        "POST /api/workspaces/:id/charts",
        "GET /api/workspaces/:id/invites",
        "GET /api/workspaces/:id/members",
        "PATCH /api/workspaces/:id",
        "POST /api/workspaces/:id/invites",
      ].sort(),
    );
    for (const { route, guarded } of resourceRoutes) expect(guarded, route).toBe(true);
  });

  it("answers 401 without a session", async () => {
    for (const request of resourceRequests(workspaceB, inviteB, chartB, datasetB)) {
      const response = await call(null, request.method, request.url, request.payload);
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(401);
      expect(response.json()).toEqual({ error: "unauthenticated" });
    }
  });
});

describe("workspace isolation", () => {
  it("gives a workspace A admin 404 on every workspace B resource and changes nothing", async () => {
    const before = await snapshot(workspaceB);
    for (const request of resourceRequests(workspaceB, inviteB, chartB, datasetB)) {
      const response = await call(ada, request.method, request.url, request.payload);
      expect(response.statusCode, `${request.method} ${request.url}`).toBe(404);
      expect(response.json()).toEqual({ error: "not_found" });
    }
    expect(await snapshot(workspaceB)).toEqual(before);
    // The same requests on workspace A's own resources succeed, so the 404 is about B.
    const inviteA = await createInvite(ada, workspaceA);
    const chartA = await createChart(ada, workspaceA);
    for (const request of resourceRequests(workspaceA, inviteA, chartA, await datasetOf(chartA))) {
      const response = await call(ada, request.method, request.url, request.payload);
      expect(response.statusCode, `${request.method} ${request.url}`).toBeLessThan(300);
    }
  });

  it("answers a workspace B resource exactly like an unknown or malformed ID", async () => {
    const pairs = [
      [`/api/workspaces/${workspaceB}`, `/api/workspaces/${randomUUID()}`, "/api/workspaces/nope"],
      [`/api/invites/${inviteB}`, `/api/invites/${randomUUID()}`, "/api/invites/nope"],
      [`/api/charts/${chartB}`, `/api/charts/${randomUUID()}`, "/api/charts/nope"],
      [`/api/datasets/${datasetB}`, `/api/datasets/${randomUUID()}`, "/api/datasets/nope"],
    ];
    for (const urls of pairs) {
      const method = urls[0]?.startsWith("/api/invites") ? "DELETE" : "GET";
      const answers = await Promise.all(urls.map((url) => call(ada, method, url)));
      for (const response of answers) {
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "not_found" });
      }
    }
  });
});

describe("role checks", () => {
  it("gives viewers and editors 403 on admin actions and lets them read", async () => {
    const viewer = await register("viewer");
    const editor = await register("editor");
    await db.membership.createMany({
      data: [
        { workspaceId: workspaceB, userId: viewer.id, role: "viewer" },
        { workspaceId: workspaceB, userId: editor.id, role: "editor" },
      ],
    });
    const before = await snapshot(workspaceB);
    const reads = new Set([
      `/api/workspaces/${workspaceB}`,
      `/api/workspaces/${workspaceB}/members`,
      `/api/workspaces/${workspaceB}/charts`,
      `/api/charts/${chartB}`,
      `/api/datasets/${datasetB}`,
    ]);
    // Chart creation is an editor action; charts/create.test.ts covers it for each role.
    const requests = resourceRequests(workspaceB, inviteB, chartB, datasetB).filter(
      (request) => !(request.method === "POST" && request.url.endsWith("/charts")),
    );
    for (const member of [viewer, editor]) {
      for (const request of requests) {
        const response = await call(member, request.method, request.url, request.payload);
        const label = `${request.method} ${request.url}`;
        if (request.method === "GET" && reads.has(request.url)) {
          expect(response.statusCode, label).toBe(200);
        } else {
          expect(response.statusCode, label).toBe(403);
          expect(response.json()).toEqual({ error: "forbidden" });
        }
      }
    }
    expect(await snapshot(workspaceB)).toEqual(before);
  });
});
