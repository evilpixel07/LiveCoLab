import { randomUUID } from "node:crypto";
import type { OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { chartRoom } from "../socket/chart-room.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// Restricted charts and per-chart overrides (AUTH-05; V-AUTH-05-1 HTTP and socket part,
// V-AUTH-05-2, V-AUTH-05-3), with the live cut-off of open sockets (PRD D21).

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

/** AC-AUTH-06-2 (PROPOSAL): a cut-off takes effect within 2 seconds. */
const CUTOFF_LIMIT_MS = 2000;

interface Account {
  id: string;
  name: string;
  session: string;
}

async function register(label: string): Promise<Account> {
  const name = `${label} tester`;
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `${label}-${randomUUID()}@example.com`,
      displayName: name,
      password: "a long enough password",
    },
  });
  expect(response.statusCode).toBe(201);
  return {
    id: response.json<{ user: { id: string } }>().user.id,
    name,
    session: cookieValue(response, SESSION_COOKIE),
  };
}

function call(account: Account, method: "GET" | "POST" | "PUT", path: string, payload?: object) {
  return injectWithCsrf(app, {
    method,
    url: path,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

/** A workspace with an admin, an editor, a viewer, and an outsider, and one chart. */
async function team() {
  const admin = await register("admin");
  const editor = await register("editor");
  const viewer = await register("viewer");
  const outsider = await register("outsider");
  const created = await call(admin, "POST", "/api/workspaces", { name: "Access team" });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
  const chart = await call(editor, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
  });
  expect(chart.statusCode).toBe(201);
  const chartId = chart.json<{ chart: { id: string } }>().chart.id;
  return { admin, editor, viewer, outsider, workspaceId, chartId };
}

type Overrides = { userId: string; level: "view" | "edit" }[];

async function setAccess(
  admin: Account,
  chartId: string,
  restricted: boolean,
  overrides: Overrides = [],
) {
  const response = await call(admin, "PUT", `/api/charts/${chartId}/access`, {
    restricted,
    overrides,
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ access: unknown }>().access;
}

async function listed(account: Account, workspaceId: string): Promise<string[]> {
  const response = await call(account, "GET", `/api/workspaces/${workspaceId}/charts`);
  expect(response.statusCode).toBe(200);
  return response.json<{ charts: { id: string }[] }>().charts.map((chart) => chart.id);
}

async function snapshotLevel(account: Account, chartId: string): Promise<number | string> {
  const response = await call(account, "GET", `/api/charts/${chartId}`);
  return response.statusCode === 200
    ? response.json<{ level: string }>().level
    : response.statusCode;
}

interface Client {
  socket: Socket;
  accessChanges: unknown[];
}

async function connect(account: Account): Promise<Client> {
  const socket = await openSocket(url, { session: account.session });
  opened.push(socket);
  const client: Client = { socket, accessChanges: [] };
  socket.on("access:changed", (payload: unknown) => client.accessChanges.push(payload));
  return client;
}

function join(client: Client, chartId: string): Promise<unknown> {
  return client.socket.emitWithAck("chart:join", { chartId });
}

function retitle(client: Client, chartId: string, title: string): Promise<OpSubmitAck> {
  return client.socket.emitWithAck("op:submit", {
    opId: randomUUID(),
    chartId,
    scope: "chart",
    baseRevision: 0,
    kind: "setField",
    target: "title",
    value: title,
  }) as Promise<OpSubmitAck>;
}

/** Resolves with the socket's next `access:changed`, or rejects after the cut-off limit. */
function nextAccessChange(client: Client): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`no access:changed within ${CUTOFF_LIMIT_MS} ms`));
    }, CUTOFF_LIMIT_MS);
    client.socket.once("access:changed", (payload: unknown) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function roomSocketIds(chartId: string): Promise<string[]> {
  return (await app.io.in(chartRoom(chartId)).fetchSockets()).map((socket) => socket.id);
}

describe("restricted charts", () => {
  it("hide the chart from members without an override, in the overview, over HTTP, and on join", async () => {
    const { admin, editor, viewer, workspaceId, chartId } = await team();
    await setAccess(admin, chartId, true);

    for (const member of [editor, viewer]) {
      expect(await listed(member, workspaceId)).not.toContain(chartId);
      expect(await snapshotLevel(member, chartId)).toBe(404);
      // A chart they cannot view looks like no chart, even on routes they could never use.
      expect((await call(member, "GET", `/api/charts/${chartId}/access`)).statusCode).toBe(404);
      const client = await connect(member);
      expect(await join(client, chartId)).toEqual({ ok: false, code: "not_found" });
    }
    // The admin is never locked out (AC-AUTH-05-4).
    expect(await listed(admin, workspaceId)).toContain(chartId);
    expect(await snapshotLevel(admin, chartId)).toBe("manage");
    expect(await join(await connect(admin), chartId)).toEqual({
      ok: true,
      chartId,
      level: "manage",
    });
  });

  it("let members with an override in at their override's level", async () => {
    const { admin, editor, viewer, workspaceId, chartId } = await team();
    await setAccess(admin, chartId, true, [
      { userId: viewer.id, level: "edit" },
      { userId: editor.id, level: "view" },
    ]);
    expect(await listed(viewer, workspaceId)).toContain(chartId);
    expect(await snapshotLevel(viewer, chartId)).toBe("edit");
    expect(await snapshotLevel(editor, chartId)).toBe("view");
  });
});

describe("overrides", () => {
  it("raise a viewer to edit and lower an editor to view, enforced on every edit", async () => {
    const { admin, editor, viewer, chartId } = await team();
    await setAccess(admin, chartId, false, [
      { userId: viewer.id, level: "edit" },
      { userId: editor.id, level: "view" },
    ]);

    const viewerClient = await connect(viewer);
    expect(await join(viewerClient, chartId)).toEqual({ ok: true, chartId, level: "edit" });
    expect((await retitle(viewerClient, chartId, "Raised viewer")).ok).toBe(true);

    // The carried-over case: an editor with a stored `view` override must not fall back to the
    // editor role anywhere.
    const editorClient = await connect(editor);
    expect(await join(editorClient, chartId)).toEqual({ ok: true, chartId, level: "view" });
    const refused = await retitle(editorClient, chartId, "Lowered editor");
    expect(refused).toMatchObject({ ok: false, code: "forbidden" });
    const stored = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    expect(stored.title).toBe("Raised viewer");
  });

  it("never lower an admin, even one with a stored override from before a promotion", async () => {
    const { admin, editor, workspaceId, chartId } = await team();
    await setAccess(admin, chartId, true, [{ userId: editor.id, level: "view" }]);
    await db.membership.update({
      where: { workspaceId_userId: { workspaceId, userId: editor.id } },
      data: { role: "admin" },
    });
    expect(await snapshotLevel(editor, chartId)).toBe("manage");
    expect((await call(editor, "GET", `/api/charts/${chartId}/access`)).statusCode).toBe(200);
  });

  it("are replaced as a whole and listed by member name with the chart's dataset", async () => {
    const { admin, editor, viewer, chartId } = await team();
    await setAccess(admin, chartId, true, [
      { userId: viewer.id, level: "edit" },
      { userId: editor.id, level: "view" },
    ]);
    const access = await setAccess(admin, chartId, true, [{ userId: viewer.id, level: "view" }]);
    const chart = await db.chart.findUniqueOrThrow({
      where: { id: chartId },
      select: { dataset: { select: { id: true, name: true } } },
    });
    expect(access).toEqual({
      chartId,
      restricted: true,
      dataset: chart.dataset,
      overrides: [{ userId: viewer.id, displayName: viewer.name, level: "view" }],
    });
    expect(await db.chartAccess.count({ where: { chartId } })).toBe(1);
    const read = await call(admin, "GET", `/api/charts/${chartId}/access`);
    expect(read.json()).toEqual({ access });
  });

  it("of members who left grant nothing and are not listed", async () => {
    const { admin, viewer, workspaceId, chartId } = await team();
    await setAccess(admin, chartId, true, [{ userId: viewer.id, level: "edit" }]);
    await db.membership.delete({
      where: { workspaceId_userId: { workspaceId, userId: viewer.id } },
    });
    expect(await snapshotLevel(viewer, chartId)).toBe(404);
    const read = await call(admin, "GET", `/api/charts/${chartId}/access`);
    expect(read.json<{ access: { overrides: unknown[] } }>().access.overrides).toEqual([]);
  });
});

describe("changing access", () => {
  it("is refused to editors and viewers (403) and to non-members (404)", async () => {
    const { editor, viewer, outsider, chartId } = await team();
    for (const member of [editor, viewer]) {
      expect((await call(member, "GET", `/api/charts/${chartId}/access`)).statusCode).toBe(403);
      const put = await call(member, "PUT", `/api/charts/${chartId}/access`, {
        restricted: true,
        overrides: [{ userId: member.id, level: "edit" }],
      });
      expect(put.statusCode).toBe(403);
    }
    const put = await call(outsider, "PUT", `/api/charts/${chartId}/access`, {
      restricted: true,
      overrides: [],
    });
    expect(put.statusCode).toBe(404);
    const stored = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    expect(stored.restricted).toBe(false);
    expect(await db.chartAccess.count({ where: { chartId } })).toBe(0);
  });

  it("rejects overrides for non-members, admins, or the same member twice, changing nothing", async () => {
    const { admin, viewer, outsider, chartId } = await team();
    const cases: [Overrides, Record<string, string>][] = [
      [
        [{ userId: outsider.id, level: "view" }],
        { overrides: "Give access only to members of this workspace." },
      ],
      [
        [{ userId: randomUUID(), level: "view" }],
        { overrides: "Give access only to members of this workspace." },
      ],
      [
        [{ userId: admin.id, level: "view" }],
        { overrides: "Admins always have full access to every chart." },
      ],
      [
        [
          { userId: viewer.id, level: "view" },
          { userId: viewer.id, level: "edit" },
        ],
        { overrides: "Give each member one level." },
      ],
    ];
    for (const [overrides, fields] of cases) {
      const response = await call(admin, "PUT", `/api/charts/${chartId}/access`, {
        restricted: true,
        overrides,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "invalid_input", fields });
    }
    const malformed = await call(admin, "PUT", `/api/charts/${chartId}/access`, {
      restricted: "yes",
      overrides: [{ userId: viewer.id, level: "manage" }],
    });
    expect(malformed.statusCode).toBe(400);
    const stored = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    expect(stored.restricted).toBe(false);
    expect(await db.chartAccess.count({ where: { chartId } })).toBe(0);
  });

  it("does not move the chart up the overview", async () => {
    const { admin, chartId } = await team();
    const before = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    await setAccess(admin, chartId, true);
    const after = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    expect(after.updatedAt).toEqual(before.updatedAt);
  });
});

describe("live cut-off after an access change commits", () => {
  it("removes members who lost view and tells others their new level", async () => {
    const { admin, editor, viewer, chartId } = await team();
    const viewerClient = await connect(viewer);
    const editorClient = await connect(editor);
    const adminClient = await connect(admin);
    await join(viewerClient, chartId);
    await join(editorClient, chartId);
    await join(adminClient, chartId);

    // Restricted, with only the editor let in at view.
    const viewerChange = nextAccessChange(viewerClient);
    const editorChange = nextAccessChange(editorClient);
    await setAccess(admin, chartId, true, [{ userId: editor.id, level: "view" }]);
    expect(await viewerChange).toEqual({ chartId, level: "none" });
    expect(await editorChange).toEqual({ chartId, level: "view" });
    expect(await roomSocketIds(chartId)).toEqual(
      expect.arrayContaining([editorClient.socket.id, adminClient.socket.id]),
    );
    expect(await roomSocketIds(chartId)).not.toContain(viewerClient.socket.id);
    expect(await retitle(editorClient, chartId, "Not now")).toMatchObject({ ok: false });

    // Back to unrestricted with no overrides: the editor edits again.
    const editorBack = nextAccessChange(editorClient);
    await setAccess(admin, chartId, false);
    expect(await editorBack).toEqual({ chartId, level: "edit" });
    expect((await retitle(editorClient, chartId, "Editing again")).ok).toBe(true);
    expect(adminClient.accessChanges).toEqual([]);
  });
});
