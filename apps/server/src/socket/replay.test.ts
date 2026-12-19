import { randomUUID } from "node:crypto";
import type { ChartReplayPayload, OpAppliedPayload, OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { loadConfig } from "../config.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const url = await listen(app);

// The same server with OP_RETENTION=10, read the way the server reads its environment.
const smallRetention = loadConfig({
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://unused",
  APP_ORIGIN: TEST_APP_ORIGIN,
  OP_RETENTION: "10",
}).opRetention;
const smallApp = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  opRetention: smallRetention,
});
const smallUrl = await listen(smallApp);

afterAll(async () => {
  await app.close();
  await smallApp.close();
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

interface Snapshot {
  revision: number;
  datasetRevision: number;
  chart: { title: string; dataset: { id: string } };
  columns: { id: string }[];
  rows: { id: string; data: Record<string, unknown> }[];
}

/** A workspace with an admin and an editor, one chart, and its Sample data IDs. */
async function team() {
  const admin = await register("admin");
  const editor = await register("editor");
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Replay team" },
    cookies: { [SESSION_COOKIE]: admin.session },
  });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.create({ data: { workspaceId, userId: editor.id, role: "editor" } });
  const chart = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: editor.session },
  });
  expect(chart.statusCode).toBe(201);
  const chartId = chart.json<{ chart: { id: string } }>().chart.id;
  const initial = await app.inject({
    method: "GET",
    url: `/api/charts/${chartId}`,
    cookies: { [SESSION_COOKIE]: editor.session },
  });
  const snapshot = initial.json<Snapshot>();
  const visits = snapshot.columns[1]?.id;
  if (visits === undefined) throw new Error("Sample data has a Visits column");
  return {
    admin,
    editor,
    workspaceId,
    chartId,
    datasetId: snapshot.chart.dataset.id,
    visits,
    rowIds: snapshot.rows.map((row) => row.id),
  };
}

type Team = Awaited<ReturnType<typeof team>>;

/** A connected socket that records the chart events it receives. */
interface Client {
  socket: Socket;
  snapshots: Snapshot[];
  replays: ChartReplayPayload[];
  applied: OpAppliedPayload[];
}

async function connect(session: string, at: string = url): Promise<Client> {
  const socket = await openSocket(at, { session });
  opened.push(socket);
  const client: Client = { socket, snapshots: [], replays: [], applied: [] };
  socket.on("chart:snapshot", (payload: Snapshot) => client.snapshots.push(payload));
  socket.on("chart:replay", (payload: ChartReplayPayload) => client.replays.push(payload));
  socket.on("op:applied", (payload: OpAppliedPayload) => client.applied.push(payload));
  return client;
}

function join(client: Client, payload: object): Promise<unknown> {
  return client.socket.emitWithAck("chart:join", payload);
}

function submit(client: Client, op: object): Promise<OpSubmitAck> {
  return client.socket.emitWithAck("op:submit", op) as Promise<OpSubmitAck>;
}

function setTitle(chartId: string, value: string, opId: string = randomUUID()) {
  return {
    opId,
    chartId,
    scope: "chart",
    baseRevision: 0,
    kind: "setField",
    target: "title",
    value,
  };
}

function setCell(t: Team, value: number, row = 0, opId: string = randomUUID()) {
  return {
    opId,
    chartId: t.chartId,
    scope: "dataset",
    baseRevision: 1,
    kind: "setCell",
    target: { datasetId: t.datasetId, rowId: t.rowIds[row], columnId: t.visits },
    value,
  };
}

/** Commits `op` and returns its revision. */
async function commit(client: Client, op: object): Promise<number> {
  const ack = await submit(client, op);
  if (!ack.ok) throw new Error(`operation rejected: ${ack.code}`);
  return ack.revision;
}

/** Resolves once `client` has seen `count` `op:applied` events. */
async function appliedCount(client: Client, count: number): Promise<void> {
  await expect.poll(() => client.applied.length).toBe(count);
}

describe("chart:join with sinceRevision and sinceDatasetRevision", () => {
  it("replays exactly the operations committed after the given revisions, in order", async () => {
    const t = await team();
    const author = await connect(t.editor.session);
    expect(await join(author, { chartId: t.chartId })).toMatchObject({ ok: true });
    // Committed before the other user's last confirmed state, so not part of the replay.
    await commit(author, setTitle(t.chartId, "Seen already"));
    await commit(author, setCell(t, 1));

    const offline = await connect(t.admin.session);
    expect(await join(offline, { chartId: t.chartId })).toMatchObject({ ok: true });
    const seen = offline.snapshots[0];
    expect(seen).toMatchObject({ revision: 1, datasetRevision: 2 });
    offline.socket.close();

    const missed = [
      setTitle(t.chartId, "One"),
      setCell(t, 10, 0),
      setTitle(t.chartId, "Two"),
      setCell(t, 20, 1),
      setTitle(t.chartId, "Three"),
    ];
    for (const op of missed) await commit(author, op);

    const back = await connect(t.admin.session);
    expect(
      await join(back, { chartId: t.chartId, sinceRevision: 1, sinceDatasetRevision: 2 }),
    ).toEqual({ ok: true, chartId: t.chartId, level: "manage" });
    expect(back.snapshots).toEqual([]);
    expect(back.replays).toHaveLength(1);
    const replay = back.replays[0];
    const chartOps = missed.filter((op) => op.scope === "chart");
    const datasetOps = missed.filter((op) => op.scope === "dataset");
    expect(replay).toEqual({
      chartId: t.chartId,
      revision: 4,
      datasetRevision: 4,
      source: null,
      chartOps: chartOps.map((op, i) => ({
        opId: op.opId,
        scope: "chart",
        scopeId: t.chartId,
        revision: 2 + i,
        kind: "setField",
        target: "title",
        value: op.value,
        authorId: t.editor.id,
      })),
      datasetOps: datasetOps.map((op, i) => ({
        opId: op.opId,
        scope: "dataset",
        scopeId: t.datasetId,
        revision: 3 + i,
        kind: "setCell",
        target: op.target,
        value: op.value,
        authorId: t.editor.id,
      })),
    });

    // Nothing missed: an empty replay.
    const current = await connect(t.admin.session);
    await join(current, { chartId: t.chartId, sinceRevision: 4, sinceDatasetRevision: 4 });
    expect(current.replays).toEqual([
      {
        chartId: t.chartId,
        chartOps: [],
        datasetOps: [],
        revision: 4,
        datasetRevision: 4,
        source: null,
      },
    ]);
  });

  it("then takes the resent queue with its original opIds, applying committed ones once", async () => {
    const t = await team();
    const observer = await connect(t.editor.session);
    await join(observer, { chartId: t.chartId });

    const offline = await connect(t.admin.session);
    await join(offline, { chartId: t.chartId });
    // Committed just before the connection dropped; the client never saw the ack.
    const first = setTitle(t.chartId, "Offline 1");
    const firstRevision = await commit(offline, first);
    offline.socket.close();
    const queued = [first, setTitle(t.chartId, "Offline 2"), setCell(t, 333)];

    await commit(observer, setTitle(t.chartId, "Online"));
    await commit(observer, setCell(t, 5, 1));
    await appliedCount(observer, 3);

    const back = await connect(t.admin.session);
    await join(back, { chartId: t.chartId, sinceRevision: 0, sinceDatasetRevision: 1 });
    expect(back.replays[0]?.chartOps.map((op) => op.opId)).toEqual([
      first.opId,
      observer.applied[1]?.opId,
    ]);
    expect(back.replays[0]?.datasetOps.map((op) => op.opId)).toEqual([observer.applied[2]?.opId]);

    const acks = [];
    for (const op of queued) acks.push(await submit(back, op));
    expect(acks).toEqual([
      { ok: true, opId: first.opId, revision: firstRevision },
      { ok: true, opId: queued[1]?.opId, revision: 3 },
      { ok: true, opId: queued[2]?.opId, revision: 3 },
    ]);
    // The already-committed one is not applied or broadcast again.
    await appliedCount(observer, 5);
    expect(observer.applied.map((op) => op.opId)).toEqual([
      first.opId,
      observer.applied[1]?.opId,
      observer.applied[2]?.opId,
      queued[1]?.opId,
      queued[2]?.opId,
    ]);
    const rows = await db.operation.findMany({
      where: { opId: { in: queued.map((op) => op.opId) } },
      select: { opId: true },
    });
    expect(rows).toHaveLength(3);
    const chart = await db.chart.findUniqueOrThrow({ where: { id: t.chartId } });
    expect(chart).toMatchObject({ title: "Offline 2", revision: 3 });
  });

  it("sends a snapshot when a scope is more than OP_RETENTION operations behind", async () => {
    expect(smallRetention).toBe(10);
    const t = await team();
    const author = await connect(t.editor.session, smallUrl);
    await join(author, { chartId: t.chartId });
    for (let i = 1; i <= 15; i += 1) await commit(author, setTitle(t.chartId, `Title ${i}`));

    const back = await connect(t.admin.session, smallUrl);
    expect(
      await join(back, { chartId: t.chartId, sinceRevision: 0, sinceDatasetRevision: 1 }),
    ).toEqual({ ok: true, chartId: t.chartId, level: "manage" });
    expect(back.replays).toEqual([]);
    expect(back.snapshots).toHaveLength(1);
    expect(back.snapshots[0]).toMatchObject({
      revision: 15,
      datasetRevision: 1,
      chart: { title: "Title 15" },
    });
    // The pending queue is resent after the snapshot and applied.
    const pending = [setTitle(t.chartId, "After snapshot"), setCell(t, 77)];
    expect(await commit(back, pending[0] as object)).toBe(16);
    expect(await commit(back, pending[1] as object)).toBe(2);
    const chart = await db.chart.findUniqueOrThrow({ where: { id: t.chartId } });
    expect(chart.title).toBe("After snapshot");

    // Exactly OP_RETENTION behind is still replayed.
    const edge = await connect(t.admin.session, smallUrl);
    await join(edge, { chartId: t.chartId, sinceRevision: 6, sinceDatasetRevision: 2 });
    expect(edge.snapshots).toEqual([]);
    expect(edge.replays[0]?.chartOps.map((op) => op.revision)).toEqual([
      7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
    ]);
    // One more behind on the chart scope alone is a snapshot.
    const beyond = await connect(t.admin.session, smallUrl);
    await join(beyond, { chartId: t.chartId, sinceRevision: 5, sinceDatasetRevision: 2 });
    expect(beyond.replays).toEqual([]);
    expect(beyond.snapshots[0]).toMatchObject({ revision: 16, datasetRevision: 2 });
  });

  it("sends a snapshot when the revisions cannot be replayed", async () => {
    const t = await team();
    const author = await connect(t.editor.session);
    await join(author, { chartId: t.chartId });
    await commit(author, setTitle(t.chartId, "Moved on"));
    const cases = [
      // Ahead of the server.
      { sinceRevision: 99, sinceDatasetRevision: 1 },
      { sinceRevision: 1, sinceDatasetRevision: 99 },
      // Dataset revision 1 is the created Sample data, which no operation produced.
      { sinceRevision: 0, sinceDatasetRevision: 0 },
      // Only one of the two revisions.
      { sinceRevision: 0 },
      {},
    ];
    for (const since of cases) {
      const client = await connect(t.admin.session);
      expect(await join(client, { chartId: t.chartId, ...since })).toMatchObject({ ok: true });
      expect(client.replays, JSON.stringify(since)).toEqual([]);
      expect(client.snapshots[0], JSON.stringify(since)).toMatchObject({ revision: 1 });
    }
    for (const since of [{ sinceRevision: -1 }, { sinceRevision: 1.5 }, { sinceRevision: "1" }]) {
      const client = await connect(t.admin.session);
      expect(await join(client, { chartId: t.chartId, sinceDatasetRevision: 1, ...since })).toEqual(
        { ok: false, code: "invalid" },
      );
      expect(client.replays).toEqual([]);
      expect(client.snapshots).toEqual([]);
    }
  });

  it("re-checks access on every rejoin", async () => {
    const t = await team();
    const editor = await connect(t.editor.session);
    await join(editor, { chartId: t.chartId });
    editor.socket.close();

    // Downgraded to viewer while offline: the rejoin succeeds at view, and edits are refused.
    await db.membership.update({
      where: { workspaceId_userId: { workspaceId: t.workspaceId, userId: t.editor.id } },
      data: { role: "viewer" },
    });
    const viewer = await connect(t.editor.session);
    expect(
      await join(viewer, { chartId: t.chartId, sinceRevision: 0, sinceDatasetRevision: 1 }),
    ).toEqual({ ok: true, chartId: t.chartId, level: "view" });
    expect(viewer.replays).toHaveLength(1);
    const resent = await submit(viewer, setTitle(t.chartId, "Offline edit"));
    expect(resent).toMatchObject({ ok: false, code: "forbidden" });
    viewer.socket.close();

    // Removed while offline: no replay, no snapshot, not in the room.
    await db.membership.delete({
      where: { workspaceId_userId: { workspaceId: t.workspaceId, userId: t.editor.id } },
    });
    const removed = await connect(t.editor.session);
    expect(
      await join(removed, { chartId: t.chartId, sinceRevision: 0, sinceDatasetRevision: 1 }),
    ).toEqual({ ok: false, code: "not_found" });
    expect(removed.replays).toEqual([]);
    expect(removed.snapshots).toEqual([]);
    const admin = await connect(t.admin.session);
    await join(admin, { chartId: t.chartId });
    await commit(admin, setTitle(t.chartId, "Not for the removed user"));
    await appliedCount(admin, 1);
    expect(removed.applied).toEqual([]);
  });
});
