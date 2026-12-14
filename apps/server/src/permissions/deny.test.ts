import { randomUUID } from "node:crypto";
import type { OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// Every ✗ of the permission matrix (ARCHITECTURE.md section 6.2) for the routes and events that
// exist, for each role and chart override, over HTTP and the socket (V-AUTH-04-1, V-AUTH-04-2):
// each is refused and nothing changes. Each refusal is paired with a principal the matrix
// allows, so a refusal cannot come from a malformed request.

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const url = await listen(app);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const opened: Socket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.close();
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

function call(account: Account, method: Method, path: string, payload?: object) {
  const cookies = { [SESSION_COOKIE]: account.session };
  if (method === "GET") return app.inject({ method, url: path, cookies });
  return injectWithCsrf(app, { method, url: path, cookies, ...(payload && { payload }) });
}

/** The principals of the matrix's columns, in one workspace. */
type Who = "admin" | "editor" | "viewer" | "viewerEdit" | "editorView";

let people: Record<Who, Account>;
let workspaceId: string;
/** A chart with overrides: `viewerEdit` has edit and `editorView` has view on it. */
let chartId: string;
/** A restricted chart with no overrides. */
let restrictedId: string;
let datasetId: string;
let inviteId: string;
/** A viewer the member routes act on. */
let spareId: string;
let rowId: string;
let visits: string;

beforeAll(async () => {
  const admin = await register("admin");
  people = {
    admin,
    editor: await register("editor"),
    viewer: await register("viewer"),
    viewerEdit: await register("viewer-edit"),
    editorView: await register("editor-view"),
  };
  const created = await call(admin, "POST", "/api/workspaces", { name: "Matrix" });
  workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: people.editor.id, role: "editor" },
      { workspaceId, userId: people.viewer.id, role: "viewer" },
      { workspaceId, userId: people.viewerEdit.id, role: "viewer" },
      { workspaceId, userId: people.editorView.id, role: "editor" },
    ],
  });
  spareId = (await register("spare")).id;
  await db.membership.create({ data: { workspaceId, userId: spareId, role: "viewer" } });
  const charts = `/api/workspaces/${workspaceId}/charts`;
  const chart = (await call(admin, "POST", charts, { type: "bar" })).json<{
    chart: { id: string; dataset: { id: string } };
  }>().chart;
  chartId = chart.id;
  datasetId = chart.dataset.id;
  restrictedId = (await call(admin, "POST", charts, { type: "line" })).json<{
    chart: { id: string };
  }>().chart.id;
  const overrides = await call(admin, "PUT", `/api/charts/${chartId}/access`, {
    restricted: false,
    overrides: [
      { userId: people.viewerEdit.id, level: "edit" },
      { userId: people.editorView.id, level: "view" },
    ],
  });
  expect(overrides.statusCode).toBe(200);
  const restrict = await call(admin, "PUT", `/api/charts/${restrictedId}/access`, {
    restricted: true,
    overrides: [],
  });
  expect(restrict.statusCode).toBe(200);
  const invite = await call(admin, "POST", `/api/workspaces/${workspaceId}/invites`, {
    role: "viewer",
  });
  inviteId = invite.json<{ invite: { id: string } }>().invite.id;
  const dataset = (await call(admin, "GET", `/api/datasets/${datasetId}`)).json<{
    dataset: { columns: { id: string; name: string }[] };
  }>();
  const page = (await call(admin, "GET", `/api/datasets/${datasetId}/rows`)).json<{
    rows: { id: string }[];
  }>();
  rowId = page.rows[0]?.id ?? "";
  visits = dataset.dataset.columns.find((column) => column.name === "Visits")?.id ?? "";
});

/** Everything a refused request could have changed. */
async function stored() {
  const [workspace, memberships, invites, charts, rows, access, operations] = await Promise.all([
    db.workspace.findUnique({ where: { id: workspaceId } }),
    db.membership.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
    db.invite.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
    db.chart.findMany({ where: { workspaceId }, orderBy: { id: "asc" } }),
    db.datasetRow.findMany({ where: { datasetId }, orderBy: { rowId: "asc" } }),
    db.chartAccess.findMany({ orderBy: [{ chartId: "asc" }, { userId: "asc" }] }),
    db.operation.count({ where: { workspaceId } }),
  ]);
  return { workspace, memberships, invites, charts, rows, access, operations };
}

interface HttpCase {
  action: string;
  method: Method;
  path: () => string;
  payload?: () => object;
  /** The allowed principal's body, when it must differ (to leave shared state as it was). */
  allowedPayload?: () => object;
  /** Refused with 403. */
  denied: Who[];
  /** Refused with 404: the chart is hidden from them. */
  hidden?: Who[];
  /** Allowed (checked last, as it may change things). */
  allowed: Who;
}

const HTTP_CASES: HttpCase[] = [
  {
    action: "workspace.manage",
    method: "PATCH",
    path: () => `/api/workspaces/${workspaceId}`,
    payload: () => ({ name: "Renamed" }),
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    action: "member.manage (list invites)",
    method: "GET",
    path: () => `/api/workspaces/${workspaceId}/invites`,
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    action: "member.manage (create invite)",
    method: "POST",
    path: () => `/api/workspaces/${workspaceId}/invites`,
    payload: () => ({ role: "admin" }),
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    action: "member.manage (revoke invite)",
    method: "DELETE",
    path: () => `/api/invites/${inviteId}`,
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    action: "member.manage (change role)",
    method: "PATCH",
    path: () => `/api/workspaces/${workspaceId}/members/${spareId}`,
    payload: () => ({ role: "admin" }),
    allowedPayload: () => ({ role: "viewer" }),
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    action: "member.manage (remove)",
    method: "DELETE",
    path: () => `/api/workspaces/${workspaceId}/members/${spareId}`,
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    // A chart override never grants a workspace action.
    action: "chart.create",
    method: "POST",
    path: () => `/api/workspaces/${workspaceId}/charts`,
    payload: () => ({ type: "bar" }),
    denied: ["viewer", "viewerEdit"],
    allowed: "editor",
  },
  {
    action: "chart.manageAccess (read)",
    method: "GET",
    path: () => `/api/charts/${chartId}/access`,
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    action: "chart.manageAccess (change)",
    method: "PUT",
    path: () => `/api/charts/${chartId}/access`,
    payload: () => ({ restricted: true, overrides: [] }),
    allowedPayload: () => ({
      restricted: false,
      overrides: [
        { userId: people.viewerEdit.id, level: "edit" },
        { userId: people.editorView.id, level: "view" },
      ],
    }),
    denied: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
  {
    action: "chart.view (restricted, no override)",
    method: "GET",
    path: () => `/api/charts/${restrictedId}`,
    denied: [],
    hidden: ["editor", "viewer", "viewerEdit", "editorView"],
    allowed: "admin",
  },
];

describe("HTTP", () => {
  it("refuses every action the matrix denies, for each role and override, changing nothing", async () => {
    const before = await stored();
    for (const item of HTTP_CASES) {
      for (const [who, status] of [
        ...item.denied.map((who) => [who, 403] as const),
        ...(item.hidden ?? []).map((who) => [who, 404] as const),
      ]) {
        const response = await call(people[who], item.method, item.path(), item.payload?.());
        expect(response.statusCode, `${item.action} as ${who}`).toBe(status);
      }
    }
    expect(await stored()).toEqual(before);

    for (const item of HTTP_CASES) {
      const payload = (item.allowedPayload ?? item.payload)?.();
      const response = await call(people[item.allowed], item.method, item.path(), payload);
      expect(response.statusCode, `${item.action} as ${item.allowed}`).toBeLessThan(300);
    }
  });
});

interface Client {
  socket: Socket;
}

async function connect(who: Who): Promise<Client> {
  const socket = await openSocket(url, { session: people[who].session });
  opened.push(socket);
  return { socket };
}

function join(client: Client, id: string): Promise<unknown> {
  return client.socket.emitWithAck("chart:join", { chartId: id });
}

function submit(client: Client, op: object): Promise<OpSubmitAck> {
  return client.socket.emitWithAck("op:submit", {
    opId: randomUUID(),
    chartId,
    ...op,
  }) as Promise<OpSubmitAck>;
}

/** One operation of each kind on the overrides chart. */
function edits() {
  return {
    setField: { scope: "chart", baseRevision: 0, kind: "setField", target: "title", value: "X" },
    setCell: {
      scope: "dataset",
      baseRevision: 1,
      kind: "setCell",
      target: { datasetId, rowId, columnId: visits },
      value: 1,
    },
    insertRow: {
      scope: "dataset",
      baseRevision: 1,
      kind: "insertRow",
      target: { datasetId, rowId: randomUUID(), afterRowId: null },
      value: {},
    },
    deleteRow: {
      scope: "dataset",
      baseRevision: 1,
      kind: "deleteRow",
      target: { datasetId, rowId },
      value: null,
    },
  };
}

describe("socket", () => {
  it("refuses every edit to viewers and to editors with a view override, changing nothing", async () => {
    const before = await stored();
    for (const who of ["viewer", "editorView"] as const) {
      const client = await connect(who);
      expect(await join(client, chartId)).toEqual({ ok: true, chartId, level: "view" });
      for (const [kind, op] of Object.entries(edits())) {
        const ack = await submit(client, op);
        expect(ack, `${kind} as ${who}`).toMatchObject({ ok: false, code: "forbidden" });
      }
    }
    expect(await stored()).toEqual(before);

    // A viewer with an edit override may edit this chart and its data through it.
    const raised = await connect("viewerEdit");
    expect(await join(raised, chartId)).toEqual({ ok: true, chartId, level: "edit" });
    expect((await submit(raised, edits().setField)).ok).toBe(true);
    expect((await submit(raised, edits().setCell)).ok).toBe(true);
  });

  it("refuses to join a restricted chart without an override, whatever the role", async () => {
    for (const who of ["editor", "viewer", "viewerEdit", "editorView"] as const) {
      expect(await join(await connect(who), restrictedId)).toEqual({
        ok: false,
        code: "not_found",
      });
    }
    expect(await join(await connect("admin"), restrictedId)).toEqual({
      ok: true,
      chartId: restrictedId,
      level: "manage",
    });
  });

  it("re-checks the level against stored state on every edit, not the level at join", async () => {
    const charts = `/api/workspaces/${workspaceId}/charts`;
    const fresh = (await call(people.admin, "POST", charts, { type: "bar" })).json<{
      chart: { id: string };
    }>().chart.id;
    const client = await connect("editor");
    expect(await join(client, fresh)).toEqual({ ok: true, chartId: fresh, level: "edit" });
    const title = (value: string) => ({
      chartId: fresh,
      scope: "chart",
      baseRevision: 0,
      kind: "setField",
      target: "title",
      value,
    });
    expect((await submit(client, title("Before"))).ok).toBe(true);

    // Lowered behind the socket's back: no access:changed reaches it, as if the cut-off were
    // still on its way. The edit is refused all the same.
    await db.chartAccess.create({
      data: { chartId: fresh, userId: people.editor.id, level: "view" },
    });
    expect(await submit(client, title("After a lowering"))).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    await db.chartAccess.deleteMany({ where: { chartId: fresh } });
    await db.chart.update({ where: { id: fresh }, data: { restricted: true } });
    expect(await submit(client, title("After a restriction"))).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    await db.membership.update({
      where: { workspaceId_userId: { workspaceId, userId: people.editor.id } },
      data: { role: "viewer" },
    });
    await db.chart.update({ where: { id: fresh }, data: { restricted: false } });
    expect(await submit(client, title("After a demotion"))).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    await db.membership.update({
      where: { workspaceId_userId: { workspaceId, userId: people.editor.id } },
      data: { role: "editor" },
    });
    const stored = await db.chart.findUniqueOrThrow({ where: { id: fresh } });
    expect(stored.title).toBe("Before");
  });
});
