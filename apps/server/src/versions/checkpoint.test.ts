import { randomUUID } from "node:crypto";
import type { VersionCreatedPayload } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { loadConfig } from "../config.js";
import { createDb } from "../db.js";
import { readDatasetSnapshot } from "../datasets/snapshots.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { uploadHelpers } from "../test/uploads.js";
import { CHECKPOINT_SCAN_MS, type CheckpointThresholds } from "./checkpoints.js";
import { changedSettings } from "./model.js";

// Automatic and forced versions (V-COL-03-1, V-COL-03-3). The scan's timer is fake. Idle time is
// measured by the database's clock, so a test passes time by moving the last changes back.

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

const db = createDb(process.env.DATABASE_URL ?? "");
const apps: FastifyInstance[] = [];
const sockets: Socket[] = [];

async function start(checkpoints?: CheckpointThresholds) {
  const app = await buildApp({
    appOrigin: TEST_APP_ORIGIN,
    db,
    authRateLimits: NO_AUTH_RATE_LIMITS,
    ...(checkpoints === undefined ? {} : { checkpoints }),
  });
  apps.push(app);
  return { app, url: await listen(app) };
}

const { app, url } = await start();
const { register, workspace, preview } = uploadHelpers(app, db);

beforeAll(async () => {
  // Charts that other test files changed would be due as well, and be saved before the ones here.
  await db.$executeRaw`
    UPDATE charts SET last_op_at = NULL, ops_since_version = 0 WHERE last_op_at IS NOT NULL`;
});
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});
afterAll(async () => {
  await Promise.all(apps.map((each) => each.close()));
  vi.useRealTimers();
  await db.$disconnect();
});

/** Lets `ms` pass with no change to any chart, then each server's next scan run and finish. */
async function elapse(ms: number) {
  await db.$executeRaw`
    UPDATE charts SET last_op_at = last_op_at - make_interval(secs => ${ms / 1000}::float8)
    WHERE last_op_at IS NOT NULL`;
  vi.advanceTimersByTime(CHECKPOINT_SCAN_MS);
  await Promise.all(apps.map((each) => each.checkpoints.settled()));
}

function call(session: string, method: "POST" | "PATCH" | "PUT", path: string, payload: object) {
  return injectWithCsrf(app, {
    method,
    url: path,
    payload,
    cookies: { [SESSION_COOKIE]: session },
  });
}

async function chart(session: string, workspaceId: string, datasetId?: string) {
  const response = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    ...(datasetId === undefined ? {} : { datasetId }),
  });
  expect(response.statusCode, response.body).toBe(201);
  const created = response.json<{ chart: { id: string; dataset: { id: string } } }>().chart;
  return { chartId: created.id, datasetId: created.dataset.id };
}

/** A socket on the chart, with the versions it is told about. */
async function join(session: string, chartId: string, at = url) {
  const socket = await openSocket(at, { session });
  sockets.push(socket);
  const created: VersionCreatedPayload[] = [];
  socket.on("chart:version_created", (version: VersionCreatedPayload) => created.push(version));
  expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  return { socket, created };
}

const submit = (socket: Socket, op: object) =>
  socket.emitWithAck("op:submit", { opId: randomUUID(), baseRevision: 0, ...op }) as Promise<{
    ok: boolean;
  }>;
const retitle = (socket: Socket, chartId: string, value: string) =>
  submit(socket, { chartId, scope: "chart", kind: "setField", target: "title", value });

const versionsOf = (chartId: string) =>
  db.chartVersion.findMany({ where: { chartId }, orderBy: { number: "asc" } });

/** The dataset's first two rows and its columns. */
async function dataOf(datasetId: string) {
  const { columns } = await db.dataset.findUniqueOrThrow({ where: { id: datasetId } });
  const rows = await db.datasetRow.findMany({ where: { datasetId }, orderBy: { position: "asc" } });
  return {
    columns: columns as unknown as { id: string; name: string; type: string }[],
    rowIds: rows.map((row) => row.rowId),
  };
}

const cellOp = (
  chartId: string,
  datasetId: string,
  rowId: string,
  columnId: string,
  value: number,
) => ({
  chartId,
  scope: "dataset",
  kind: "setCell",
  target: { datasetId, rowId, columnId },
  value,
});

describe("the first version", () => {
  it("is the chart as it was created, by the person who created it", async () => {
    const { session, userId, workspaceId } = await workspace("first");
    const { chartId, datasetId } = await chart(session, workspaceId);
    expect(await versionsOf(chartId)).toMatchObject([
      {
        number: 1,
        kind: "auto",
        chartRevision: 0,
        datasetId,
        datasetRevision: 1,
        authorIds: [userId],
        summary: { start: "created" },
      },
    ]);
    // Creating it is not a change that would be saved again.
    await elapse(120_000);
    expect(await versionsOf(chartId)).toHaveLength(1);
  });

  it("is saved for a chart from before version history just before its next change", async () => {
    const { session, workspaceId } = await workspace("legacy");
    const { chartId, datasetId } = await chart(session, workspaceId);
    const other = await chart(session, workspaceId, datasetId);
    await db.chartVersion.deleteMany({ where: { chart: { workspaceId } } });
    await db.chart.updateMany({ where: { workspaceId }, data: { versionSeq: 0 } });
    const { columns, rowIds } = await dataOf(datasetId);
    const { socket } = await join(session, chartId);
    const visits = columns[1]?.id ?? "";
    const op = cellOp(chartId, datasetId, rowIds[0] ?? "", visits, 999);
    expect(await submit(socket, op)).toMatchObject({ ok: true });
    for (const id of [chartId, other.chartId]) {
      expect(await versionsOf(id)).toMatchObject([
        { number: 1, datasetRevision: 1, authorIds: [], summary: { start: "existing" } },
      ]);
    }
    const snapshot = await readDatasetSnapshot(db, datasetId, 1);
    expect(snapshot?.rows[0]?.data[visits]).toBe(120);
  });
});

describe("after a pause", () => {
  it("saves one version 60 seconds after the last change, with authors, data, and summary", async () => {
    const { session, userId, workspaceId } = await workspace("idle");
    const { chartId, datasetId } = await chart(session, workspaceId);
    const editor = await register("second");
    await db.membership.create({ data: { workspaceId, userId: editor.userId, role: "editor" } });
    const { columns, rowIds } = await dataOf(datasetId);
    const visits = columns[1]?.id ?? "";
    const a = await join(session, chartId);
    const b = await join(editor.session, chartId);

    await retitle(a.socket, chartId, "Spring visits");
    // The same cell twice is one changed cell.
    for (const value of [1, 2]) {
      await submit(b.socket, cellOp(chartId, datasetId, rowIds[0] ?? "", visits, value));
    }
    await submit(a.socket, {
      chartId,
      scope: "dataset",
      kind: "insertRow",
      target: { datasetId, rowId: randomUUID(), afterRowId: null },
      value: {},
    });
    await submit(a.socket, {
      chartId,
      scope: "dataset",
      kind: "deleteRow",
      target: { datasetId, rowId: rowIds[1] },
      value: null,
    });
    const before = await db.chart.findUniqueOrThrow({ where: { id: chartId } });

    await elapse(55_000);
    expect(await versionsOf(chartId)).toHaveLength(1);
    await elapse(5000);
    const [, version, ...more] = await versionsOf(chartId);
    expect(more).toEqual([]);
    expect(version).toMatchObject({
      number: 2,
      kind: "auto",
      label: null,
      title: "Spring visits",
      chartRevision: 1,
      datasetRevision: 5,
      authorIds: [userId, editor.userId],
      summary: {
        start: null,
        settings: ["title"],
        data: null,
        steps: false,
        cellsChanged: 1,
        rowsAdded: 1,
        rowsRemoved: 1,
      },
    });
    const snapshot = await readDatasetSnapshot(db, datasetId, 5);
    expect(snapshot?.reason).toBe("checkpoint");
    expect(snapshot?.rows.map((row) => row.id)).not.toContain(rowIds[1]);
    expect(snapshot?.rows.find((row) => row.id === rowIds[0])?.data[visits]).toBe(2);
    const told = [{ chartId, version: 2, kind: "auto", label: null }];
    await vi.waitFor(() => {
      expect(a.created).toEqual(told);
      expect(b.created).toEqual(told);
    });
    // Saving a version is not an edit: the overview's "last updated" stays.
    const after = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    expect(after.updatedAt).toEqual(before.updatedAt);

    // Nothing changed since, so there is nothing to save.
    await elapse(600_000);
    expect(await versionsOf(chartId)).toHaveLength(2);
  });

  it("saves every chart on the changed dataset, not one that only compares with it", async () => {
    const { session, workspaceId } = await workspace("shared");
    const { chartId, datasetId } = await chart(session, workspaceId);
    const other = await chart(session, workspaceId, datasetId);
    const comparing = await chart(session, workspaceId);
    const { columns, rowIds } = await dataOf(datasetId);
    await db.chart.update({
      where: { id: comparing.chartId },
      data: { config: { comparison: { datasetId } } },
    });
    const { socket } = await join(session, chartId);
    const op = cellOp(chartId, datasetId, rowIds[0] ?? "", columns[1]?.id ?? "", 5);
    expect(await submit(socket, op)).toMatchObject({ ok: true });
    await elapse(60_000);
    for (const id of [chartId, other.chartId]) {
      expect(await versionsOf(id)).toMatchObject([
        { number: 1 },
        { number: 2, datasetRevision: 2, summary: { cellsChanged: 1 } },
      ]);
    }
    expect(await versionsOf(comparing.chartId)).toHaveLength(1);
  });

  it("counts saved transformation steps as a change, and keeps them in the version", async () => {
    const { session, userId, workspaceId } = await workspace("steps");
    const { chartId, datasetId } = await chart(session, workspaceId);
    const { columns } = await dataOf(datasetId);
    const steps = [
      { id: randomUUID(), type: "sort", keys: [{ columnId: columns[1]?.id, direction: "desc" }] },
    ];
    const saved = await call(session, "PUT", `/api/datasets/${datasetId}/pipeline`, {
      steps,
      basePipelineVersion: 0,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    await elapse(60_000);
    expect((await versionsOf(chartId))[1]).toMatchObject({
      pipeline: steps,
      authorIds: [userId],
      summary: { steps: true, cellsChanged: 0 },
    });
  });

  it("still saves the version when the server restarts first, and only once with two servers", async () => {
    const { session, workspaceId } = await workspace("restart");
    const { chartId } = await chart(session, workspaceId);
    const first = await start();
    const { socket } = await join(session, chartId, first.url);
    expect(await retitle(socket, chartId, "Before the restart")).toMatchObject({ ok: true });
    await first.app.close();
    expect(await versionsOf(chartId)).toHaveLength(1);

    await start();
    await elapse(60_000);
    expect(await versionsOf(chartId)).toMatchObject([
      { number: 1 },
      { number: 2, title: "Before the restart" },
    ]);
  });
});

describe("after many changes", () => {
  it("saves one version at 50 changes without waiting for a pause", async () => {
    const { session, workspaceId } = await workspace("many");
    const { chartId } = await chart(session, workspaceId);
    const second = await register("many-second");
    await db.membership.create({ data: { workspaceId, userId: second.userId, role: "editor" } });
    const people = [await join(session, chartId), await join(second.session, chartId)];
    const edit = (count: number) =>
      Promise.all(
        people.flatMap(({ socket }) =>
          Array.from({ length: count }, (_, at) => retitle(socket, chartId, `Title ${at}`)),
        ),
      );
    expect((await edit(24)).every((ack) => ack.ok)).toBe(true);
    await pause(300);
    expect(await versionsOf(chartId)).toHaveLength(1);
    expect((await edit(1)).every((ack) => ack.ok)).toBe(true);
    await vi.waitFor(async () => expect(await versionsOf(chartId)).toHaveLength(2));
    expect((await versionsOf(chartId))[1]).toMatchObject({ kind: "auto", chartRevision: 50 });
    expect(await db.chart.findUniqueOrThrow({ where: { id: chartId } })).toMatchObject({
      opsSinceVersion: 0,
      lastOpAt: null,
      versionAuthorIds: [],
    });
  });
});

describe("the thresholds", () => {
  const env = { DATABASE_URL: "postgresql://unused", NODE_ENV: "development" };

  it("come from CHECKPOINT_IDLE_MS and CHECKPOINT_MAX_OPS, 60 seconds and 50 by default", () => {
    expect(loadConfig(env).checkpoints).toEqual({ idleMs: 60_000, maxOps: 50 });
    expect(
      loadConfig({ ...env, CHECKPOINT_IDLE_MS: "5000", CHECKPOINT_MAX_OPS: "5" }).checkpoints,
    ).toEqual({ idleMs: 5000, maxOps: 5 });
    expect(() => loadConfig({ ...env, CHECKPOINT_MAX_OPS: "0" })).toThrow();
  });

  describe("when lowered", () => {
    let low: Awaited<ReturnType<typeof start>>;
    beforeAll(async () => {
      // Only this server may save here, so the other test servers' own thresholds do not matter.
      await Promise.all(apps.splice(1).map((each) => each.close()));
      low = await start(
        loadConfig({ ...env, CHECKPOINT_IDLE_MS: "5000", CHECKPOINT_MAX_OPS: "5" }).checkpoints,
      );
    });

    it("change when versions are saved", async () => {
      const { session, workspaceId } = await workspace("lowered");
      const { chartId } = await chart(session, workspaceId);
      const { socket } = await join(session, chartId, low.url);
      for (const n of [1, 2, 3, 4]) await retitle(socket, chartId, `Title ${n}`);
      await pause(200);
      expect(await versionsOf(chartId)).toHaveLength(1);
      await retitle(socket, chartId, "Title 5");
      await vi.waitFor(async () => expect(await versionsOf(chartId)).toHaveLength(2));

      await retitle(socket, chartId, "Title 6");
      await elapse(3000);
      expect(await versionsOf(chartId)).toHaveLength(2);
      await elapse(2000);
      expect((await versionsOf(chartId))[2]).toMatchObject({ number: 3, title: "Title 6" });
    });
  });
});

describe("before the data is replaced", () => {
  /** Uploads and confirms a CSV, into `replace` when given; returns the dataset. */
  async function importCsv(
    session: string,
    workspaceId: string,
    text: string,
    replace?: { replaceDatasetId: string; expectedDatasetRevision: number },
  ) {
    const upload = await preview(session, workspaceId, "data.csv", Buffer.from(text));
    const response = await call(session, "POST", `/api/uploads/${upload.id}/confirm`, {
      columns: upload.columns.map((column) => ({ type: column.type })),
      ...replace,
    });
    expect([200, 201], response.body).toContain(response.statusCode);
    return response.json<{ dataset: { id: string; revision: number } }>().dataset;
  }

  it("saves a forced version of every chart on the dataset before an import", async () => {
    const { session, userId, workspaceId } = await workspace("import");
    const { chartId, datasetId } = await chart(session, workspaceId);
    const untouched = await chart(session, workspaceId, datasetId);
    const { created, socket } = await join(session, chartId);
    await retitle(socket, chartId, "Mine");
    await importCsv(session, workspaceId, "city,visits\nOslo,1\n", {
      replaceDatasetId: datasetId,
      expectedDatasetRevision: 1,
    });
    const versions = await versionsOf(chartId);
    expect(versions).toMatchObject([
      { number: 1 },
      { number: 2, kind: "forced", title: "Mine", datasetRevision: 1, authorIds: [userId] },
    ]);
    expect(await readDatasetSnapshot(db, datasetId, 1)).not.toBeNull();
    await vi.waitFor(() =>
      expect(created).toEqual([{ chartId, version: 2, kind: "forced", label: null }]),
    );
    // Its first version already holds what it showed, so another would be a duplicate.
    expect(await versionsOf(untouched.chartId)).toHaveLength(1);

    // The new data is a change of its own, on both charts.
    await elapse(60_000);
    for (const id of [chartId, untouched.chartId]) {
      expect((await versionsOf(id)).at(-1)).toMatchObject({
        kind: "auto",
        datasetRevision: 2,
        summary: { data: "import" },
      });
    }
  });

  it("saves a forced version before a chart switches datasets", async () => {
    const { session, workspaceId } = await workspace("switch");
    const { chartId, datasetId } = await chart(session, workspaceId);
    const to = await importCsv(session, workspaceId, "city,visits\nOslo,1\n");
    const { socket } = await join(session, chartId);
    await retitle(socket, chartId, "Before the switch");
    const switched = await call(session, "PATCH", `/api/charts/${chartId}`, { datasetId: to.id });
    expect(switched.statusCode, switched.body).toBe(200);
    expect(await versionsOf(chartId)).toMatchObject([
      { number: 1 },
      { number: 2, kind: "forced", datasetId, title: "Before the switch" },
    ]);
    await elapse(60_000);
    expect((await versionsOf(chartId))[2]).toMatchObject({
      kind: "auto",
      datasetId: to.id,
      summary: { data: "switch" },
    });
  });

  it("removes a workspace with its versions and their snapshots together", async () => {
    const { session, workspaceId } = await workspace("removed");
    const { chartId } = await chart(session, workspaceId);
    await db.workspace.delete({ where: { id: workspaceId } });
    expect(await versionsOf(chartId)).toEqual([]);
  });
});

describe("changedSettings", () => {
  it("names each differing path, and takes a comparison as one setting", () => {
    const before = { encoding: { x: "a", y: ["b"] }, legend: { visible: true }, comparison: null };
    const after = {
      encoding: { x: "c", y: ["b"], series: null },
      comparison: { datasetId: "d", layout: "overlay" },
      axes: { x: { label: "Month" } },
    };
    expect(changedSettings(before, after)).toEqual([
      "axes.x.label",
      "comparison",
      "encoding.x",
      "legend.visible",
    ]);
    expect(changedSettings(after, after)).toEqual([]);
  });
});
