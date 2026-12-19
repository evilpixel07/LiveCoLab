import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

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

function get(account: Account | null, url: string) {
  const cookies: Record<string, string> =
    account === null ? {} : { [SESSION_COOKIE]: account.session };
  return app.inject({ method: "GET", url, cookies });
}

function post(account: Account, url: string, payload: object) {
  return injectWithCsrf(app, {
    method: "POST",
    url,
    payload,
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

interface Snapshot {
  chart: {
    id: string;
    workspaceId: string;
    title: string;
    type: string;
    dataset: { id: string; name: string };
    updatedAt: string;
  };
  config: { encoding: { x: string; y: string[] } };
  revision: number;
  datasetRevision: number;
  columns: { id: string; name: string; type: string }[];
  rows: { id: string; data: Record<string, unknown> }[];
  level: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let admin: Account;
let editor: Account;
let viewer: Account;
let outsider: Account;
let workspaceId: string;
let chartId: string;
let chartUrl: string;

beforeAll(async () => {
  admin = await register("admin");
  editor = await register("editor");
  viewer = await register("viewer");
  outsider = await register("outsider");
  const created = await post(admin, "/api/workspaces", { name: "Snapshot team" });
  workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
  await post(outsider, "/api/workspaces", { name: "Elsewhere" });
  const chart = await post(editor, `/api/workspaces/${workspaceId}/charts`, { type: "bar" });
  expect(chart.statusCode).toBe(201);
  chartId = chart.json<{ chart: { id: string } }>().chart.id;
  chartUrl = `/api/charts/${chartId}`;
});

describe("GET /api/charts/:id", () => {
  it("returns config, revisions, and the Sample data rows with stable IDs in order", async () => {
    const response = await get(viewer, chartUrl);
    expect(response.statusCode).toBe(200);
    const snapshot = response.json<Snapshot>();
    expect(snapshot.chart).toEqual({
      id: chartId,
      workspaceId,
      title: "Monthly visits",
      type: "bar",
      dataset: { id: expect.any(String), name: "Sample data", readOnly: false, source: null },
      updatedAt: expect.any(String),
    });
    expect(snapshot.revision).toBe(0);
    expect(snapshot.datasetRevision).toBe(1);

    const [month, visits] = snapshot.columns;
    expect(snapshot.columns).toEqual([
      { id: expect.stringMatching(UUID), name: "Month", type: "string" },
      { id: expect.stringMatching(UUID), name: "Visits", type: "number" },
    ]);
    expect(snapshot.config).toEqual({ encoding: { x: month?.id, y: [visits?.id] } });

    // Rows are keyed by column ID and come back in the Sample data order.
    expect(
      snapshot.rows.map((row) => [row.data[month?.id ?? ""], row.data[visits?.id ?? ""]]),
    ).toEqual([
      ["January", 120],
      ["February", 145],
      ["March", 170],
      ["April", 155],
    ]);
    for (const row of snapshot.rows) expect(row.id).toMatch(UUID);
    expect(new Set(snapshot.rows.map((row) => row.id)).size).toBe(4);

    // The IDs are stored, not generated per read: a second read returns the same ones.
    const again = (await get(viewer, chartUrl)).json<Snapshot>();
    expect(again.rows.map((row) => row.id)).toEqual(snapshot.rows.map((row) => row.id));
    expect(again.columns).toEqual(snapshot.columns);
  });

  it("gives each member their own level", async () => {
    const levels: [Account, string][] = [
      [viewer, "view"],
      [editor, "edit"],
      [admin, "manage"],
    ];
    for (const [member, level] of levels) {
      const response = await get(member, chartUrl);
      expect(response.statusCode).toBe(200);
      expect(response.json<Snapshot>().level).toBe(level);
    }
  });

  it("answers 404 to non-members and for unknown or malformed IDs, 401 without a session", async () => {
    for (const url of [chartUrl, `/api/charts/${randomUUID()}`, "/api/charts/nope"]) {
      const response = await get(outsider, url);
      expect(response.statusCode, url).toBe(404);
      expect(response.json()).toEqual({ error: "not_found" });
    }
    // A member of the chart's workspace also gets 404 for an unknown ID.
    expect((await get(admin, `/api/charts/${randomUUID()}`)).statusCode).toBe(404);
    const anonymous = await get(null, chartUrl);
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toEqual({ error: "unauthenticated" });
  });

  it("answers from the chart's stored workspace, whatever the caller belongs to", async () => {
    // The outsider administers another workspace; that membership grants nothing here.
    const outsiderWorkspaces = await get(outsider, "/api/workspaces");
    expect(outsiderWorkspaces.json<{ workspaces: unknown[] }>().workspaces).toHaveLength(1);
    expect((await get(outsider, chartUrl)).statusCode).toBe(404);
  });
});
