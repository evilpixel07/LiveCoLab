import { randomUUID } from "node:crypto";
import type { ChartResource } from "@livecolab/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { chartLoader } from "../charts/access.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import type { ActiveSession } from "../auth/session.js";
import { permissionGuard, type ResourceLoader } from "./guard.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

// The callers each loader was given, by request ID.
const callers = new Map<string, ActiveSession>();
const realLoader = chartLoader(db);

/**
 * A chart loader that, like the stored overrides will, reports a `view` override for one member.
 * The guard must decide with that override, not with the member's editor role.
 */
let viewOverrideFor: string | null = null;
const overridingLoader: ResourceLoader<ChartResource> = async (request, caller) => {
  callers.set(request.id, caller);
  const chart = await realLoader(request, caller);
  if (chart === null || caller.user.id !== viewOverrideFor) return chart;
  return { ...chart, override: "view" };
};

// Test-only routes behind the guard, added before the app is ready.
for (const action of ["chart.view", "chart.edit"] as const) {
  const guard = permissionGuard(db, action, overridingLoader);
  app.get(`/test/${action}/:id`, { preHandler: guard.preHandler }, async (request) => {
    const { session, resource } = guard.access(request);
    return { sessionId: session.sessionId, override: resource.override };
  });
}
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

function get(account: Account, url: string) {
  return app.inject({ method: "GET", url, cookies: { [SESSION_COOKIE]: account.session } });
}

let admin: Account;
let editor: Account;
let chartId: string;

beforeAll(async () => {
  admin = await register("admin");
  editor = await register("editor");
  const workspace = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Guarded" },
    cookies: { [SESSION_COOKIE]: admin.session },
  });
  const workspaceId = workspace.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.create({ data: { workspaceId, userId: editor.id, role: "editor" } });
  const chart = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: editor.session },
  });
  chartId = chart.json<{ chart: { id: string } }>().chart.id;
});

describe("the permission guard's resource loader", () => {
  it("receives the caller the guard resolved, with the same session the handler sees", async () => {
    const response = await get(editor, `/test/chart.view/${chartId}`);
    expect(response.statusCode).toBe(200);
    const caller = [...callers.values()].at(-1);
    expect(caller?.user.id).toBe(editor.id);
    expect(response.json<{ sessionId: string }>().sessionId).toBe(caller?.sessionId);
  });

  it("reports no stored override today, so an editor edits", async () => {
    viewOverrideFor = null;
    const response = await get(editor, `/test/chart.edit/${chartId}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.objectContaining({ override: null }));
  });

  it("cannot grant edit to an editor whose override for this caller is view", async () => {
    viewOverrideFor = editor.id;
    try {
      const edit = await get(editor, `/test/chart.edit/${chartId}`);
      expect(edit.statusCode).toBe(403);
      expect(edit.json()).toEqual({ error: "forbidden" });
      const view = await get(editor, `/test/chart.view/${chartId}`);
      expect(view.statusCode).toBe(200);
      expect(view.json()).toEqual(expect.objectContaining({ override: "view" }));
      // The override is per caller: an admin on the same chart is unaffected.
      expect((await get(admin, `/test/chart.edit/${chartId}`)).statusCode).toBe(200);
    } finally {
      viewOverrideFor = null;
    }
  });
});
