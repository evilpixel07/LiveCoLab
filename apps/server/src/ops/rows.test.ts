import { randomUUID } from "node:crypto";
import type { OpAppliedPayload, OpRejectedPayload, OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// Row and cell operations on a dataset (RTV-03, RTV-06): insertRow, deleteRow, and setCell
// against stable row IDs, broadcast to every chart bound to the dataset, refused on read-only
// datasets.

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

async function register(label: string) {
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
  datasetRevision: number;
  columns: { id: string; name: string }[];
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

/**
 * A workspace with an editor and a viewer, a bar chart of the Sample data, and a second chart
 * bound to the same dataset.
 */
async function setup() {
  const editor = await register("editor");
  const viewer = await register("viewer");
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Rows team" },
    cookies: { [SESSION_COOKIE]: editor.session },
  });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.create({ data: { workspaceId, userId: viewer.id, role: "viewer" } });
  const chart = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: editor.session },
  });
  const chartId = chart.json<{ chart: { id: string } }>().chart.id;
  const initial = await snapshot(editor.session, chartId);
  const datasetId = (
    await db.chart.findUniqueOrThrow({ where: { id: chartId }, select: { datasetId: true } })
  ).datasetId;
  const other = await db.chart.create({
    data: { workspaceId, datasetId, title: "Same data", type: "line", config: {} },
    select: { id: true },
  });
  const [month, visits] = initial.columns;
  if (month === undefined || visits === undefined) throw new Error("Sample data has 2 columns");
  return {
    editor,
    viewer,
    chartId,
    otherChartId: other.id,
    datasetId,
    month: month.id,
    visits: visits.id,
    rowIds: initial.rows.map((row) => row.id),
  };
}

interface Client {
  socket: Socket;
  applied: OpAppliedPayload[];
  rejected: OpRejectedPayload[];
}

async function joined(session: string, chartId: string): Promise<Client> {
  const socket = await openSocket(url, { session });
  opened.push(socket);
  const client: Client = { socket, applied: [], rejected: [] };
  socket.on("op:applied", (payload: OpAppliedPayload) => client.applied.push(payload));
  socket.on("op:rejected", (payload: OpRejectedPayload) => client.rejected.push(payload));
  const ack = (await socket.emitWithAck("chart:join", { chartId })) as { ok: boolean };
  expect(ack.ok).toBe(true);
  return client;
}

function submit(client: Client, op: unknown): Promise<OpSubmitAck> {
  return client.socket.emitWithAck("op:submit", op) as Promise<OpSubmitAck>;
}

function insertRow(
  chartId: string,
  datasetId: string,
  afterRowId: string | null,
  value: Record<string, unknown> = {},
  rowId: string = randomUUID(),
) {
  return {
    opId: randomUUID(),
    chartId,
    scope: "dataset",
    baseRevision: 1,
    kind: "insertRow",
    target: { datasetId, rowId, afterRowId },
    value,
  };
}

function deleteRow(chartId: string, datasetId: string, rowId: string) {
  return {
    opId: randomUUID(),
    chartId,
    scope: "dataset",
    baseRevision: 1,
    kind: "deleteRow",
    target: { datasetId, rowId },
    value: null,
  };
}

function setCell(
  chartId: string,
  datasetId: string,
  rowId: string,
  columnId: string,
  value: unknown,
) {
  return {
    opId: randomUUID(),
    chartId,
    scope: "dataset",
    baseRevision: 1,
    kind: "setCell",
    target: { datasetId, rowId, columnId },
    value,
  };
}

/** Gives events that should not arrive the same chance to arrive as those that did. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 150));
}

async function datasetRevision(datasetId: string): Promise<number> {
  const dataset = await db.dataset.findUniqueOrThrow({
    where: { id: datasetId },
    select: { revision: true },
  });
  return dataset.revision;
}

describe("insertRow", () => {
  it("adds a row after the named row, before the first, and after the last, with stable IDs", async () => {
    const s = await setup();
    const client = await joined(s.editor.session, s.chartId);
    const [jan, feb, mar, apr] = s.rowIds;
    if (jan === undefined || feb === undefined || mar === undefined || apr === undefined) {
      throw new Error("Sample data has 4 rows");
    }

    const middle = insertRow(s.chartId, s.datasetId, feb, { [s.month]: "Mid", [s.visits]: 150 });
    const first = insertRow(s.chartId, s.datasetId, null, { [s.month]: "First" });
    const last = insertRow(s.chartId, s.datasetId, apr);
    for (const op of [middle, first, last]) {
      expect(await submit(client, op)).toMatchObject({ ok: true, opId: op.opId });
    }

    const after = await snapshot(s.editor.session, s.chartId);
    expect(after.rows.map((row) => row.id)).toEqual([
      first.target.rowId,
      jan,
      feb,
      middle.target.rowId,
      mar,
      apr,
      last.target.rowId,
    ]);
    // Columns the insert left out are stored empty.
    expect(after.rows[0]?.data).toEqual({ [s.month]: "First", [s.visits]: null });
    expect(after.rows.at(-1)?.data).toEqual({ [s.month]: null, [s.visits]: null });
    expect(after.rows[3]?.data).toEqual({ [s.month]: "Mid", [s.visits]: 150 });
  });

  it("keeps order through many inserts at the same place without renumbering other rows", async () => {
    const s = await setup();
    const client = await joined(s.editor.session, s.chartId);
    const [jan, feb] = s.rowIds;
    const before = await db.datasetRow.findMany({
      where: { datasetId: s.datasetId },
      select: { rowId: true, position: true },
    });
    // Each new row goes right after January, so the newest is closest to it.
    const inserted: string[] = [];
    for (let i = 0; i < 25; i += 1) {
      const op = insertRow(s.chartId, s.datasetId, jan ?? null, { [s.visits]: i });
      expect((await submit(client, op)).ok).toBe(true);
      inserted.unshift(op.target.rowId);
    }
    const ids = (await snapshot(s.editor.session, s.chartId)).rows.map((row) => row.id);
    expect(ids.slice(0, 27)).toEqual([jan, ...inserted, feb]);
    const unchanged = await db.datasetRow.findMany({
      where: { datasetId: s.datasetId, rowId: { in: before.map((row) => row.rowId) } },
      select: { rowId: true, position: true },
    });
    expect(unchanged).toEqual(expect.arrayContaining(before));
  });

  it("broadcasts to every chart bound to the dataset after commit", async () => {
    const s = await setup();
    const sender = await joined(s.editor.session, s.chartId);
    const watcher = await joined(s.viewer.session, s.otherChartId);
    const op = insertRow(s.chartId, s.datasetId, s.rowIds[0] ?? null, { [s.visits]: 7 });
    const ack = await submit(sender, op);
    expect(ack.ok).toBe(true);
    await expect.poll(() => watcher.applied.length).toBe(1);
    expect(watcher.applied[0]).toMatchObject({
      opId: op.opId,
      scope: "dataset",
      scopeId: s.datasetId,
      kind: "insertRow",
      target: op.target,
      value: { [s.visits]: 7 },
      revision: ack.ok ? ack.revision : -1,
    });
    // The other chart's viewers read the same rows.
    const other = await snapshot(s.viewer.session, s.otherChartId);
    expect(other.rows.map((row) => row.id)).toContain(op.target.rowId);
  });

  it("rejects an insert after a deleted row with target_missing and changes nothing", async () => {
    const s = await setup();
    const client = await joined(s.editor.session, s.chartId);
    const gone = s.rowIds[1] ?? "";
    expect((await submit(client, deleteRow(s.chartId, s.datasetId, gone))).ok).toBe(true);
    const revision = await datasetRevision(s.datasetId);
    const op = insertRow(s.chartId, s.datasetId, gone);
    expect(await submit(client, op)).toEqual({ ok: false, opId: op.opId, code: "target_missing" });
    expect(client.rejected).toContainEqual({ opId: op.opId, code: "target_missing" });
    expect(await datasetRevision(s.datasetId)).toBe(revision);
    expect(await db.datasetRow.count({ where: { rowId: op.target.rowId } })).toBe(0);
  });

  it("rejects a used row ID, an unknown column, and a value of the wrong type with invalid", async () => {
    const s = await setup();
    const client = await joined(s.editor.session, s.chartId);
    const revision = await datasetRevision(s.datasetId);
    const used = s.rowIds[2] ?? "";
    const cases = [
      insertRow(s.chartId, s.datasetId, null, {}, used),
      insertRow(s.chartId, s.datasetId, null, { [randomUUID()]: 1 }),
      insertRow(s.chartId, s.datasetId, null, { [s.visits]: "many" }),
      insertRow(s.chartId, s.datasetId, null, { [s.month]: 12 }),
    ];
    for (const op of cases) {
      expect(await submit(client, op)).toEqual({ ok: false, opId: op.opId, code: "invalid" });
    }
    expect(await datasetRevision(s.datasetId)).toBe(revision);
    expect(await db.datasetRow.count({ where: { datasetId: s.datasetId } })).toBe(4);
  });
});

describe("deleteRow", () => {
  it("removes the row for every chart on the dataset, then answers target_missing", async () => {
    const s = await setup();
    const sender = await joined(s.editor.session, s.chartId);
    const watcher = await joined(s.viewer.session, s.otherChartId);
    const [jan, feb, mar, apr] = s.rowIds;
    const op = deleteRow(s.chartId, s.datasetId, mar ?? "");
    expect((await submit(sender, op)).ok).toBe(true);
    await expect.poll(() => watcher.applied.map((applied) => applied.kind)).toEqual(["deleteRow"]);
    expect(watcher.applied[0]?.target).toEqual(op.target);
    expect((await snapshot(s.viewer.session, s.otherChartId)).rows.map((row) => row.id)).toEqual([
      jan,
      feb,
      apr,
    ]);

    // Deleting it again, or editing a cell of it, finds no row.
    const again = deleteRow(s.chartId, s.datasetId, mar ?? "");
    expect(await submit(sender, again)).toMatchObject({ ok: false, code: "target_missing" });
    const cell = setCell(s.chartId, s.datasetId, mar ?? "", s.visits, 1);
    expect(await submit(sender, cell)).toMatchObject({ ok: false, code: "target_missing" });
    await settle();
    expect(watcher.applied).toHaveLength(1);
  });
});

describe("permissions and read-only datasets", () => {
  it("refuses row and cell operations on a read-only dataset with invalid", async () => {
    const s = await setup();
    const client = await joined(s.editor.session, s.chartId);
    const watcher = await joined(s.viewer.session, s.otherChartId);
    await db.dataset.update({ where: { id: s.datasetId }, data: { readOnly: true } });
    const revision = await datasetRevision(s.datasetId);
    const row = s.rowIds[0] ?? "";
    for (const op of [
      setCell(s.chartId, s.datasetId, row, s.visits, 5),
      insertRow(s.chartId, s.datasetId, row),
      deleteRow(s.chartId, s.datasetId, row),
    ]) {
      expect(await submit(client, op)).toEqual({ ok: false, opId: op.opId, code: "invalid" });
    }
    expect(await datasetRevision(s.datasetId)).toBe(revision);
    expect(await db.datasetRow.count({ where: { datasetId: s.datasetId } })).toBe(4);
    // Chart settings are not dataset edits and still apply.
    const title = {
      opId: randomUUID(),
      chartId: s.chartId,
      scope: "chart",
      baseRevision: 0,
      kind: "setField",
      target: "title",
      value: "Still editable",
    };
    expect((await submit(client, title)).ok).toBe(true);
    // The snapshot tells clients the dataset is read-only.
    const response = await app.inject({
      method: "GET",
      url: `/api/charts/${s.chartId}`,
      cookies: { [SESSION_COOKIE]: s.editor.session },
    });
    expect(
      response.json<{ chart: { dataset: { readOnly: boolean } } }>().chart.dataset,
    ).toMatchObject({ readOnly: true });
    await settle();
    expect(watcher.applied).toEqual([]);
  });

  it("refuses viewers with forbidden", async () => {
    const s = await setup();
    const viewer = await joined(s.viewer.session, s.chartId);
    for (const op of [
      insertRow(s.chartId, s.datasetId, null),
      deleteRow(s.chartId, s.datasetId, s.rowIds[0] ?? ""),
    ]) {
      expect(await submit(viewer, op)).toEqual({ ok: false, opId: op.opId, code: "forbidden" });
    }
    expect(await db.datasetRow.count({ where: { datasetId: s.datasetId } })).toBe(4);
  });
});

describe("replay", () => {
  it("replays missed inserts and deletes in revision order to a rejoining client", async () => {
    const s = await setup();
    const client = await joined(s.editor.session, s.chartId);
    const start = await snapshot(s.editor.session, s.chartId);
    const insert = insertRow(s.chartId, s.datasetId, s.rowIds[0] ?? null);
    const remove = deleteRow(s.chartId, s.datasetId, s.rowIds[3] ?? "");
    expect((await submit(client, insert)).ok).toBe(true);
    expect((await submit(client, remove)).ok).toBe(true);

    const rejoin = await openSocket(url, { session: s.editor.session });
    opened.push(rejoin);
    const replayed = new Promise<{ datasetOps: { kind: string; opId: string }[] }>((resolve) => {
      rejoin.on("chart:replay", resolve);
    });
    const ack = (await rejoin.emitWithAck("chart:join", {
      chartId: s.chartId,
      sinceRevision: 0,
      sinceDatasetRevision: start.datasetRevision,
    })) as { ok: boolean };
    expect(ack.ok).toBe(true);
    const { datasetOps } = await replayed;
    expect(datasetOps.map((op) => [op.kind, op.opId])).toEqual([
      ["insertRow", insert.opId],
      ["deleteRow", remove.opId],
    ]);
  });
});
