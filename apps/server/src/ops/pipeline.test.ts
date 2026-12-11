import { randomUUID } from "node:crypto";
import type { OpAppliedPayload, OpRejectedPayload, OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE, hashSessionToken } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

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

const PASSWORD = "a long enough password";

interface Account {
  id: string;
  email: string;
  session: string;
}

async function register(label: string): Promise<Account> {
  const email = `${label}-${randomUUID()}@example.com`;
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: { email, displayName: `${label} tester`, password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  return {
    id: response.json<{ user: { id: string } }>().user.id,
    email,
    session: cookieValue(response, SESSION_COOKIE),
  };
}

/** Another session for the same user, as from another browser. */
async function login(account: Account): Promise<string> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: account.email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return cookieValue(response, SESSION_COOKIE);
}

interface Snapshot {
  config: Record<string, unknown>;
  revision: number;
  datasetRevision: number;
  chart: { title: string; dataset: { id: string } };
  columns: { id: string; name: string; type: string }[];
  rows: { id: string; data: Record<string, unknown> }[];
}

async function snapshot(session: string, chartId: string): Promise<Snapshot> {
  const response = await app.inject({
    method: "GET",
    url: `/api/charts/${chartId}`,
    cookies: { [SESSION_COOKIE]: session },
  });
  expect(response.statusCode).toBe(200);
  return response.json<Snapshot>();
}

async function createChart(workspaceId: string, session: string): Promise<string> {
  const chart = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: session },
  });
  expect(chart.statusCode).toBe(201);
  return chart.json<{ chart: { id: string } }>().chart.id;
}

/** A workspace with an admin, an editor, and a viewer, one chart, and its Sample data IDs. */
async function team() {
  const admin = await register("admin");
  const editor = await register("editor");
  const viewer = await register("viewer");
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Pipeline team" },
    cookies: { [SESSION_COOKIE]: admin.session },
  });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
  const chartId = await createChart(workspaceId, editor.session);
  const initial = await snapshot(editor.session, chartId);
  const [month, visits] = initial.columns;
  if (month === undefined || visits === undefined) throw new Error("Sample data has 2 columns");
  return {
    admin,
    editor,
    viewer,
    workspaceId,
    chartId,
    datasetId: initial.chart.dataset.id,
    monthColumn: month.id,
    visitsColumn: visits.id,
    rowIds: initial.rows.map((row) => row.id),
  };
}

/** A socket that joined the chart, recording what it receives. */
interface Client {
  socket: Socket;
  applied: OpAppliedPayload[];
  rejected: OpRejectedPayload[];
}

async function joined(session: string, chartId: string, level: string): Promise<Client> {
  const socket = await openSocket(url, { session });
  opened.push(socket);
  const client: Client = { socket, applied: [], rejected: [] };
  socket.on("op:applied", (payload: OpAppliedPayload) => client.applied.push(payload));
  socket.on("op:rejected", (payload: OpRejectedPayload) => client.rejected.push(payload));
  expect(await socket.emitWithAck("chart:join", { chartId })).toEqual({ ok: true, chartId, level });
  return client;
}

function submit(client: Client, op: unknown): Promise<OpSubmitAck> {
  return client.socket.emitWithAck("op:submit", op) as Promise<OpSubmitAck>;
}

function setField(chartId: string, target: string, value: unknown, opId: string = randomUUID()) {
  return { opId, chartId, scope: "chart", baseRevision: 0, kind: "setField", target, value };
}

function setCell(
  chartId: string,
  target: { datasetId: string; rowId: string; columnId: string },
  value: unknown,
  opId: string = randomUUID(),
) {
  return { opId, chartId, scope: "dataset", baseRevision: 1, kind: "setCell", target, value };
}

/** Gives events that should not arrive the same chance to arrive as those that did. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 150));
}

function revisionsOf(acks: OpSubmitAck[]): number[] {
  return acks.map((ack) => (ack.ok ? ack.revision : -1)).sort((a, b) => a - b);
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

async function storedChart(chartId: string) {
  return db.chart.findUniqueOrThrow({
    where: { id: chartId },
    select: { revision: true, title: true, config: true },
  });
}

describe("ordering", () => {
  it("assigns revisions exactly 1..200 to 200 concurrent operations from 10 sockets, delivered in order", async () => {
    const { editor, admin, chartId } = await team();
    const sessions = [editor.session, ...(await Promise.all(range(1, 9).map(() => login(editor))))];
    const senders = await Promise.all(sessions.map((s) => joined(s, chartId, "edit")));
    const observer = await joined(admin.session, chartId, "manage");
    const paths = ["title", "axes.x.label", "axes.y.label", "colorScheme"] as const;
    const value = (path: (typeof paths)[number], n: number) =>
      path === "colorScheme" ? (["teal", "indigo"] as const)[n % 2] : `Value ${n}`;

    const acks = await Promise.all(
      senders.flatMap((sender, s) =>
        range(0, 19).map((i) => {
          const path = paths[(s + i) % paths.length] ?? "title";
          return submit(sender, setField(chartId, path, value(path, s * 20 + i)));
        }),
      ),
    );

    expect(acks.every((ack) => ack.ok)).toBe(true);
    expect(revisionsOf(acks)).toEqual(range(1, 200));
    const stored = await db.operation.findMany({
      where: { scope: "chart", scopeId: chartId },
      orderBy: { revision: "asc" },
      select: { revision: true },
    });
    expect(stored.map((op) => op.revision)).toEqual(range(1, 200));
    expect((await storedChart(chartId)).revision).toBe(200);
    await expect.poll(() => observer.applied.length, { timeout: 10_000 }).toBe(200);
    expect(observer.applied.map((op) => op.revision)).toEqual(range(1, 200));
    for (const sender of senders) {
      await expect.poll(() => sender.applied.length, { timeout: 10_000 }).toBe(200);
      expect(sender.applied.map((op) => op.revision)).toEqual(range(1, 200));
    }
  }, 60_000);

  it("ends a field and a cell on the value of the operation that committed last", async () => {
    const { editor, admin, chartId, datasetId, visitsColumn, rowIds } = await team();
    const a = await joined(editor.session, chartId, "edit");
    const b = await joined(admin.session, chartId, "manage");
    // Separate sockets for the cells, so no socket goes over its 30-operation burst.
    const aCells = await joined(editor.session, chartId, "edit");
    const bCells = await joined(admin.session, chartId, "manage");
    const cell = { datasetId, rowId: rowIds[0] ?? "", columnId: visitsColumn };

    const [titles, cells] = await Promise.all([
      Promise.all(
        range(1, 50).map((n) =>
          submit(n % 2 === 1 ? a : b, setField(chartId, "title", `Title ${n}`)),
        ),
      ),
      Promise.all(
        range(1, 50).map((n) => submit(n % 2 === 1 ? aCells : bCells, setCell(chartId, cell, n))),
      ),
    ]);

    expect(revisionsOf(titles)).toEqual(range(1, 50));
    expect(revisionsOf(cells)).toEqual(range(2, 51));
    const lastTitle = titles.findIndex((ack) => ack.ok && ack.revision === 50) + 1;
    const lastCell = cells.findIndex((ack) => ack.ok && ack.revision === 51) + 1;
    const final = await snapshot(editor.session, chartId);
    expect(final.chart.title).toBe(`Title ${lastTitle}`);
    expect(final.rows[0]?.data[visitsColumn]).toBe(lastCell);
    expect(final.datasetRevision).toBe(51);
    for (const client of [a, b, aCells, bCells]) {
      await expect.poll(() => client.applied.length).toBe(100);
      const ops = client.applied;
      expect(ops.filter((op) => op.scope === "chart").at(-1)?.value).toBe(`Title ${lastTitle}`);
      expect(ops.filter((op) => op.scope === "dataset").at(-1)?.value).toBe(lastCell);
    }
  });

  it("keeps every value when different fields and cells change at the same time", async () => {
    const { editor, admin, chartId, datasetId, monthColumn, visitsColumn, rowIds } = await team();
    const a = await joined(editor.session, chartId, "edit");
    const b = await joined(admin.session, chartId, "manage");
    const before = await snapshot(editor.session, chartId);
    const row0 = rowIds[0] ?? "";
    const row1 = rowIds[1] ?? "";

    const acks = await Promise.all([
      submit(a, setField(chartId, "axes.x.label", "Month")),
      submit(b, setField(chartId, "axes.y.label", "Visits")),
      submit(a, setField(chartId, "colorScheme", "teal")),
      submit(b, setField(chartId, "title", "Visits by month")),
      submit(a, setCell(chartId, { datasetId, rowId: row0, columnId: visitsColumn }, 999)),
      submit(b, setCell(chartId, { datasetId, rowId: row1, columnId: monthColumn }, "Feb.")),
      submit(a, setCell(chartId, { datasetId, rowId: row1, columnId: visitsColumn }, null)),
    ]);

    expect(acks.every((ack) => ack.ok)).toBe(true);
    const after = await snapshot(editor.session, chartId);
    expect(after.chart.title).toBe("Visits by month");
    expect(after.config).toEqual({
      ...before.config,
      axes: { x: { label: "Month" }, y: { label: "Visits" } },
      colorScheme: "teal",
    });
    expect(after.rows[0]?.data[visitsColumn]).toBe(999);
    expect(after.rows[1]?.data).toEqual({ [monthColumn]: "Feb.", [visitsColumn]: null });
    expect([after.revision, after.datasetRevision]).toEqual([4, 4]);
  });
});

describe("duplicates", () => {
  it("applies a resubmitted opId once, acks the original revision, and broadcasts it once", async () => {
    const { editor, admin, chartId } = await team();
    const sender = await joined(editor.session, chartId, "edit");
    const observer = await joined(admin.session, chartId, "manage");
    const op = setField(chartId, "title", "Once");

    const concurrent = await Promise.all([submit(sender, op), submit(sender, op)]);
    const again = await submit(sender, op);
    // After a reconnect: a new socket of the same session rejoins and resends.
    sender.socket.close();
    const reconnected = await joined(editor.session, chartId, "edit");
    const resent = await submit(reconnected, op);

    for (const ack of [...concurrent, again, resent]) {
      expect(ack).toEqual({ ok: true, opId: op.opId, revision: 1 });
    }
    expect(await db.operation.count({ where: { opId: op.opId } })).toBe(1);
    expect((await storedChart(chartId)).revision).toBe(1);
    await settle();
    expect(observer.applied.map((applied) => applied.opId)).toEqual([op.opId]);
    expect(reconnected.applied).toEqual([]);

    // Another user cannot learn about the operation by reusing its opId.
    const other = await joined(admin.session, chartId, "manage");
    expect(await submit(other, { ...op, value: "Hijack" })).toEqual({
      ok: false,
      opId: op.opId,
      code: "invalid",
    });
    expect((await storedChart(chartId)).title).toBe("Once");
  });
});

describe("failures", () => {
  it("sends nothing and keeps the revision when the transaction fails before commit", async () => {
    const { editor, admin, chartId } = await team();
    const sender = await joined(editor.session, chartId, "edit");
    const observer = await joined(admin.session, chartId, "manage");
    expect(await submit(sender, setField(chartId, "title", "Before"))).toMatchObject({
      ok: true,
      revision: 1,
    });
    await expect.poll(() => observer.applied.length).toBe(1);

    // A deferred trigger runs at COMMIT, after the operation was applied and its revision
    // stored, and fails the commit for this chart only.
    await db.$executeRawUnsafe(`
      CREATE FUNCTION pipeline_test_fail() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'injected failure before commit'; END $$`);
    await db.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER pipeline_test_fail AFTER UPDATE ON operations
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (NEW.chart_id = '${chartId}'::uuid) EXECUTE FUNCTION pipeline_test_fail()`);
    const failing = setField(chartId, "title", "Never");
    let ack: OpSubmitAck;
    try {
      ack = await submit(sender, failing);
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS pipeline_test_fail ON operations");
      await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS pipeline_test_fail()");
    }

    expect(ack).toEqual({ ok: false, opId: failing.opId, code: "unavailable" });
    await expect.poll(() => sender.rejected).toEqual([{ opId: failing.opId, code: "unavailable" }]);
    await settle();
    expect(observer.applied.map((op) => op.revision)).toEqual([1]);
    expect(sender.applied.map((op) => op.revision)).toEqual([1]);
    expect(await storedChart(chartId)).toMatchObject({ revision: 1, title: "Before" });
    expect(await db.operation.count({ where: { opId: failing.opId } })).toBe(0);

    // The next operation takes the next revision: no gap.
    expect(await submit(sender, setField(chartId, "title", "After"))).toMatchObject({
      ok: true,
      revision: 2,
    });
    await expect.poll(() => observer.applied.map((op) => op.revision)).toEqual([1, 2]);
  });
});

describe("rejections", () => {
  it("rejects every edit from a viewer and from a socket that did not join the chart with forbidden", async () => {
    const { editor, viewer, chartId, datasetId, visitsColumn, rowIds, workspaceId } = await team();
    const viewerClient = await joined(viewer.session, chartId, "view");
    const notJoined = await openSocket(url, { session: editor.session });
    opened.push(notJoined);
    const cell = { datasetId, rowId: rowIds[0] ?? "", columnId: visitsColumn };

    const title = setField(chartId, "title", "Viewer edit");
    expect(await submit(viewerClient, title)).toEqual({
      ok: false,
      opId: title.opId,
      code: "forbidden",
    });
    expect(await submit(viewerClient, setCell(chartId, cell, 1))).toMatchObject({
      code: "forbidden",
    });
    expect(
      await notJoined.emitWithAck("op:submit", setField(chartId, "title", "Not joined")),
    ).toMatchObject({ code: "forbidden" });

    // A dataset that is not the chart's own, though in the same workspace.
    const otherChart = await createChart(workspaceId, editor.session);
    const otherDataset = (await snapshot(editor.session, otherChart)).chart.dataset.id;
    const editorClient = await joined(editor.session, chartId, "edit");
    expect(
      await submit(editorClient, setCell(chartId, { ...cell, datasetId: otherDataset }, 2)),
    ).toMatchObject({ code: "forbidden" });

    expect(viewerClient.rejected.map((r) => r.code)).toEqual(["forbidden", "forbidden"]);
    const after = await snapshot(editor.session, chartId);
    expect([after.revision, after.datasetRevision]).toEqual([0, 1]);
    expect(await db.operation.count({ where: { chartId } })).toBe(0);
  });

  it("rejects paths outside the allowlist and values that do not fit with invalid", async () => {
    const { editor, chartId, datasetId, monthColumn, visitsColumn, rowIds } = await team();
    const client = await joined(editor.session, chartId, "edit");
    const rowId = rowIds[0] ?? "";
    const invalid = [
      setField(chartId, "encoding.x", "anything"),
      setField(chartId, "__proto__", { polluted: true }),
      setField(chartId, "config", {}),
      setField(chartId, "type", "line"),
      setField(chartId, "title", ""),
      setField(chartId, "title", "x".repeat(81)),
      setField(chartId, "colorScheme", "neon"),
      setField(chartId, "axes.x.label", 5),
      { ...setField(chartId, "title", "Extra"), clientTime: Date.now() },
      { ...setField(chartId, "title", "Wrong scope"), scope: "dataset" },
      setCell(chartId, { datasetId, rowId, columnId: visitsColumn }, "not a number"),
      setCell(chartId, { datasetId, rowId, columnId: monthColumn }, 12),
      setCell(chartId, { datasetId, rowId, columnId: randomUUID() }, 1),
      setCell(chartId, { datasetId, rowId, columnId: visitsColumn }, { nested: 1 }),
    ];

    const acks = await Promise.all(invalid.map((op) => submit(client, op)));

    expect(acks).toEqual(invalid.map((op) => ({ ok: false, opId: op.opId, code: "invalid" })));
    expect(await submit(client, { kind: "setField" })).toEqual({
      ok: false,
      opId: null,
      code: "invalid",
    });
    const after = await snapshot(editor.session, chartId);
    expect([after.revision, after.datasetRevision]).toEqual([0, 1]);
    expect(Object.prototype).not.toHaveProperty("polluted");
  });

  it("rejects setCell on a row that does not exist with target_missing", async () => {
    const { editor, chartId, datasetId, visitsColumn } = await team();
    const client = await joined(editor.session, chartId, "edit");
    const op = setCell(chartId, { datasetId, rowId: randomUUID(), columnId: visitsColumn }, 1);

    expect(await submit(client, op)).toEqual({ ok: false, opId: op.opId, code: "target_missing" });
    expect((await snapshot(editor.session, chartId)).datasetRevision).toBe(1);
    expect(await db.operation.count({ where: { opId: op.opId } })).toBe(0);
  });

  it("rejects a payload over 16 KB", async () => {
    const { editor, chartId } = await team();
    const client = await joined(editor.session, chartId, "edit");
    const op = { ...setField(chartId, "title", "Big"), padding: "x".repeat(16 * 1024) };

    expect(await submit(client, op)).toEqual({ ok: false, opId: op.opId, code: "invalid" });
    expect((await storedChart(chartId)).revision).toBe(0);
  });

  it("rejects operations over the per-socket limit with rate_limited", async () => {
    const { editor, chartId } = await team();
    const client = await joined(editor.session, chartId, "edit");

    const acks = await Promise.all(
      range(1, 60).map((n) => submit(client, setField(chartId, "title", `Burst ${n}`))),
    );

    const accepted = acks.filter((ack) => ack.ok).length;
    const limited = acks.filter((ack) => !ack.ok && ack.code === "rate_limited").length;
    expect(accepted + limited).toBe(60);
    expect(accepted).toBeGreaterThanOrEqual(30);
    expect(limited).toBeGreaterThan(0);
    expect((await storedChart(chartId)).revision).toBe(accepted);
  });

  it("rejects an operation from a session that ended and disconnects the socket", async () => {
    const { editor, chartId } = await team();
    const client = await joined(editor.session, chartId, "edit");
    await db.session.update({
      where: { tokenHash: hashSessionToken(editor.session) },
      data: { revokedAt: new Date() },
    });
    const disconnected = new Promise((resolve) => client.socket.once("disconnect", resolve));
    const op = setField(chartId, "title", "After logout");

    expect(await submit(client, op)).toEqual({
      ok: false,
      opId: op.opId,
      code: "unauthenticated",
    });
    await disconnected;
    expect((await storedChart(chartId)).revision).toBe(0);
  });
});

describe("rooms", () => {
  it("sends a dataset operation to every chart bound to the dataset", async () => {
    const { editor, admin, workspaceId, chartId, datasetId, visitsColumn, rowIds } = await team();
    const second = await db.chart.create({
      data: { workspaceId, datasetId, title: "Same data", type: "bar", config: {} },
      select: { id: true },
    });
    const sender = await joined(editor.session, chartId, "edit");
    const onSecond = await joined(admin.session, second.id, "manage");
    const op = setCell(chartId, { datasetId, rowId: rowIds[0] ?? "", columnId: visitsColumn }, 7);

    expect(await submit(sender, op)).toEqual({ ok: true, opId: op.opId, revision: 2 });
    const expected = {
      opId: op.opId,
      scope: "dataset",
      scopeId: datasetId,
      kind: "setCell",
      target: op.target,
      value: 7,
      revision: 2,
      authorId: editor.id,
    };
    await expect.poll(() => onSecond.applied).toEqual([expected]);
    expect(sender.applied).toEqual([expected]);
  });

  it("stops sending operations to a socket evicted by recomputeChartAccess and rejects its edits", async () => {
    const { editor, admin, viewer, workspaceId, chartId } = await team();
    const evicted = await joined(viewer.session, chartId, "view");
    const downgraded = await joined(editor.session, chartId, "edit");
    const adminClient = await joined(admin.session, chartId, "manage");
    expect(await submit(adminClient, setField(chartId, "title", "Before"))).toMatchObject({
      ok: true,
    });
    await expect.poll(() => evicted.applied.length).toBe(1);

    const evictedNotice = new Promise((resolve) => evicted.socket.once("access:changed", resolve));
    const downgradedNotice = new Promise((resolve) =>
      downgraded.socket.once("access:changed", resolve),
    );
    await db.membership.delete({
      where: { workspaceId_userId: { workspaceId, userId: viewer.id } },
    });
    await db.membership.update({
      where: { workspaceId_userId: { workspaceId, userId: editor.id } },
      data: { role: "viewer" },
    });
    await app.realtime.recomputeChartAccess({ workspaceId });
    expect(await evictedNotice).toEqual({ chartId, level: "none" });
    expect(await downgradedNotice).toEqual({ chartId, level: "view" });

    expect(await submit(adminClient, setField(chartId, "title", "After"))).toMatchObject({
      ok: true,
      revision: 2,
    });
    const fromEvicted = setField(chartId, "title", "Evicted edit");
    const fromDowngraded = setField(chartId, "title", "View-only edit");
    expect(await submit(evicted, fromEvicted)).toMatchObject({ code: "forbidden" });
    expect(await submit(downgraded, fromDowngraded)).toMatchObject({ code: "forbidden" });

    await expect.poll(() => downgraded.applied.map((op) => op.revision)).toEqual([1, 2]);
    await settle();
    expect(evicted.applied.map((op) => op.revision)).toEqual([1]);
    expect(adminClient.applied.map((op) => op.revision)).toEqual([1, 2]);
    expect(await storedChart(chartId)).toMatchObject({ revision: 2, title: "After" });
  });
});
