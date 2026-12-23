import { randomUUID } from "node:crypto";
import {
  chartSnapshotPayloadSchema,
  importConfirmResponseSchema,
  pipelineChangedSchema,
  pipelineInvalidSchema,
  pipelineUpdateResponseSchema,
  type DatasetUpdatedPayload,
  type PipelineStep,
  type UploadPreviewResponse,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { uploadHelpers } from "../test/uploads.js";
import { OutputCache } from "./output.js";

// Saving a dataset's transformation steps (V-DATA-08-1, V-DATA-09-1, V-DATA-10-1 server part):
// `PUT /api/datasets/:id/pipeline` persists them for everyone, advances the dataset revision, and
// broadcasts `dataset:updated` after commit; chart snapshots carry the steps' output from the
// cache; viewers and other workspaces are refused.

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  uploadLimit: { burst: 1000, perSecond: 1000 },
});
const url = await listen(app);
const { register, workspace, preview } = uploadHelpers(app, db);
const sockets: Socket[] = [];

afterAll(async () => {
  for (const socket of sockets) socket.close();
  await app.close();
  await db.$disconnect();
});

type Upload = UploadPreviewResponse["upload"];

function call(session: string, method: "POST" | "PUT" | "GET", path: string, payload?: object) {
  return injectWithCsrf(app, {
    method,
    url: path,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: session },
  });
}

const save = (session: string, datasetId: string, steps: object[], basePipelineVersion: number) =>
  call(session, "PUT", `/api/datasets/${datasetId}/pipeline`, { steps, basePipelineVersion });

/** `valid.csv` (120 rows: date, region, visits, conversion, active) imported as suggested. */
async function dataset(session: string, workspaceId: string) {
  const upload: Upload = await preview(session, workspaceId, "valid.csv");
  const response = await call(session, "POST", `/api/uploads/${upload.id}/confirm`, {
    columns: upload.columns.map((column) =>
      column.dateOrder == null
        ? { type: column.type }
        : { type: column.type, dateOrder: column.dateOrder },
    ),
  });
  expect(response.statusCode, response.body).toBe(201);
  const { dataset } = importConfirmResponseSchema.parse(response.json());
  const column = (name: string) => {
    const found = dataset.columns.find((c) => c.name === name);
    if (found === undefined) throw new Error(name);
    return found.id;
  };
  return { id: dataset.id, column };
}

async function chartOn(session: string, workspaceId: string, datasetId: string) {
  const response = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    datasetId,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ chart: { id: string } }>().chart.id;
}

async function member(workspaceId: string, role: "viewer" | "editor") {
  const user = await register(role);
  await db.membership.create({ data: { workspaceId, userId: user.userId, role } });
  return user;
}

/**
 * A socket joined to the chart. On each `dataset:updated` it reads the dataset's revision from
 * the database at once, so a broadcast sent before commit would see the old revision.
 */
async function watch(session: string, chartId: string) {
  const socket = await openSocket(url, { session });
  sockets.push(socket);
  const updates: { payload: DatasetUpdatedPayload; storedRevision: number }[] = [];
  socket.on("dataset:updated", (payload: DatasetUpdatedPayload) => {
    void db.dataset
      .findUniqueOrThrow({ where: { id: payload.datasetId }, select: { revision: true } })
      .then(({ revision }) => updates.push({ payload, storedRevision: revision }));
  });
  expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  return { socket, updates };
}

async function snapshot(session: string, chartId: string) {
  const response = await call(session, "GET", `/api/charts/${chartId}`);
  expect(response.statusCode).toBe(200);
  return chartSnapshotPayloadSchema.parse({ chartId, ...response.json<object>() });
}

/** North's rows only, then a computed column: twice the visits. */
function northSteps(column: (name: string) => string): PipelineStep[] {
  return [
    {
      type: "filter",
      id: randomUUID(),
      condition: { columnId: column("region"), op: "eq", value: "North" },
    },
    { type: "computed", id: randomUUID(), name: "Double visits", expression: "[visits] * 2" },
  ];
}

describe("saving transformation steps", () => {
  it("persists them for everyone, advances the revision, and broadcasts after commit", async () => {
    const { session, workspaceId } = await workspace("pipeline-save");
    const { id, column } = await dataset(session, workspaceId);
    const first = await chartOn(session, workspaceId, id);
    const second = await chartOn(session, workspaceId, id);
    const editor = await member(workspaceId, "editor");
    const viewer = await member(workspaceId, "viewer");
    const watchers = [await watch(viewer.session, first), await watch(session, second)];

    const steps = northSteps(column);
    const response = await save(editor.session, id, steps, 0);
    expect(response.statusCode, response.body).toBe(200);
    const saved = pipelineUpdateResponseSchema.parse(response.json());
    expect(saved).toMatchObject({ pipeline: steps, pipelineVersion: 1, datasetRevision: 2 });
    expect(saved.columns.map((c) => c.name)).toEqual([
      "date",
      "region",
      "visits",
      "conversion",
      "active",
      "Double visits",
    ]);
    expect(saved.columns.at(-1)).toEqual({
      id: steps[1]?.id,
      name: "Double visits",
      type: "number",
    });

    const stored = await db.dataset.findUniqueOrThrow({ where: { id } });
    expect(stored).toMatchObject({ pipeline: steps, pipelineVersion: 1, revision: 2 });
    // The rows themselves are unchanged: steps apply when reading.
    expect(await db.datasetRow.count({ where: { datasetId: id } })).toBe(120);

    // Each viewer of a bound chart hears of it once, and the change was committed by then.
    for (const { updates } of watchers) {
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toEqual({
        payload: { datasetId: id, datasetRevision: 2, reason: "pipeline" },
        storedRevision: 2,
      });
    }

    // Every member's snapshot carries the output only: North's rows with the computed column.
    const view = await snapshot(viewer.session, first);
    expect(view).toMatchObject({ datasetRevision: 2, pipeline: steps, pipelineVersion: 1 });
    expect(view.rows).toBeNull();
    if (view.output?.ok !== true) throw new Error("expected output");
    const region = column("region");
    const visits = column("visits");
    expect(view.output.rows.length).toBeGreaterThan(0);
    expect(view.output.rows.length).toBeLessThan(120);
    for (const row of view.output.rows) {
      expect(row.data[region]).toBe("North");
      expect(row.data[steps[1]?.id ?? ""]).toBe((row.data[visits] as number) * 2);
    }
    const detail = await call(viewer.session, "GET", `/api/datasets/${id}`);
    expect(detail.json()).toMatchObject({ dataset: { pipeline: steps, pipelineVersion: 1 } });
    // An editor loads the raw rows separately, at the snapshot's revision.
    const raw = await call(editor.session, "GET", `/api/datasets/${id}/rows?limit=1000&revision=2`);
    expect(raw.json()).toMatchObject({ revision: 2, nextCursor: null });
    expect(raw.json<{ rows: unknown[] }>().rows).toHaveLength(120);

    // Removing every step is a save too; charts draw the raw rows again.
    const cleared = await save(session, id, [], 1);
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ pipeline: [], pipelineVersion: 2, datasetRevision: 3 });
    const plain = await snapshot(session, second);
    expect(plain).toMatchObject({ pipeline: [], output: null });
    expect(plain.rows).toHaveLength(120);
    for (const { updates } of watchers) await vi.waitFor(() => expect(updates).toHaveLength(2));
  }, 20_000);

  it("serves the output from the cache on a second read, and fresh output for a new revision", async () => {
    const { session, workspaceId } = await workspace("pipeline-cache");
    const { id, column } = await dataset(session, workspaceId);
    const chartId = await chartOn(session, workspaceId, id);
    expect((await save(session, id, northSteps(column), 0)).statusCode).toBe(200);

    const before = { ...app.outputCache.stats };
    const first = await snapshot(session, chartId);
    expect(app.outputCache.stats).toEqual({ hits: before.hits, misses: before.misses + 1 });
    const second = await snapshot(session, chartId);
    expect(app.outputCache.stats).toEqual({ hits: before.hits + 1, misses: before.misses + 1 });
    expect(second.output).toEqual(first.output);

    // A socket join's snapshot reads the same entry.
    const socket = await openSocket(url, { session });
    sockets.push(socket);
    const joined = new Promise<unknown>((resolve) => socket.once("chart:snapshot", resolve));
    expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
    expect(chartSnapshotPayloadSchema.parse(await joined).output).toEqual(first.output);
    expect(app.outputCache.stats.hits).toBe(before.hits + 2);

    // A new revision (here, a cell edit) runs the steps again on the edited rows.
    if (first.output?.ok !== true) throw new Error("expected output");
    const row = first.output.rows[0];
    if (row === undefined) throw new Error("no rows");
    const doubled = first.output.columns.at(-1)?.id ?? "";
    expect(row.data[doubled]).not.toBe(2000);
    const ack = await socket.emitWithAck("op:submit", {
      opId: randomUUID(),
      chartId,
      scope: "dataset",
      baseRevision: 2,
      kind: "setCell",
      target: { datasetId: id, rowId: row.id, columnId: column("visits") },
      value: 1000,
    });
    expect(ack).toMatchObject({ ok: true, revision: 3 });
    const edited = await snapshot(session, chartId);
    expect(app.outputCache.stats.misses).toBe(before.misses + 2);
    expect(edited.datasetRevision).toBe(3);
    if (edited.output?.ok !== true) throw new Error("expected output");
    const fresh = edited.output.rows.find((r) => r.id === row.id);
    expect(fresh?.data).toMatchObject({ [column("visits")]: 1000, [doubled]: 2000 });
    // The next read of revision 3 is a hit with the same fresh output.
    expect((await snapshot(session, chartId)).output).toEqual(edited.output);
    expect(app.outputCache.stats.misses).toBe(before.misses + 2);
  });

  it("transforms a read-only dataset without changing its rows", async () => {
    const { session, workspaceId } = await workspace("pipeline-read-only");
    const { id, column } = await dataset(session, workspaceId);
    const chartId = await chartOn(session, workspaceId, id);
    // As an API source is stored.
    await db.dataset.update({ where: { id }, data: { readOnly: true } });
    const rowsOf = () =>
      db.datasetRow.findMany({
        where: { datasetId: id },
        orderBy: [{ position: "asc" }, { rowId: "asc" }],
        select: { rowId: true, position: true, data: true },
      });
    const before = await rowsOf();

    const steps = northSteps(column);
    const response = await save(session, id, steps, 0);
    expect(response.statusCode, response.body).toBe(200);
    const view = await snapshot(session, chartId);
    expect(view).toMatchObject({ datasetRevision: 2, pipeline: steps });
    expect(view.output).toMatchObject({ ok: true });
    expect(await rowsOf()).toEqual(before);
    expect(await db.dataset.findUniqueOrThrow({ where: { id } })).toMatchObject({
      readOnly: true,
      rowCount: 120,
    });

    // Its cells still cannot be edited.
    const socket = await openSocket(url, { session });
    sockets.push(socket);
    expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
    const edit = await socket.emitWithAck("op:submit", {
      opId: randomUUID(),
      chartId,
      scope: "dataset",
      baseRevision: 2,
      kind: "setCell",
      target: { datasetId: id, rowId: before[0]?.rowId ?? "", columnId: column("visits") },
      value: 1,
    });
    expect(edit).toMatchObject({ ok: false, code: "invalid" });
    expect(await rowsOf()).toEqual(before);
  });

  it("refuses viewers, other workspaces, and steps that cannot run, changing nothing", async () => {
    const { session, workspaceId } = await workspace("pipeline-denied");
    const { id, column } = await dataset(session, workspaceId);
    const chartId = await chartOn(session, workspaceId, id);
    const viewer = await member(workspaceId, "viewer");
    const watcher = await watch(viewer.session, chartId);
    const outsider = await workspace("pipeline-outsider");
    const steps = northSteps(column);

    const denied = await save(viewer.session, id, steps, 0);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({ error: "forbidden" });
    expect((await save(outsider.session, id, steps, 0)).statusCode).toBe(404);
    expect((await save(session, randomUUID(), steps, 0)).statusCode).toBe(404);

    // Steps naming a column the dataset lacks, or with a bad expression, are refused with the
    // step and, for the expression, the character.
    const missing = await save(
      session,
      id,
      [{ type: "rename", id: randomUUID(), columnId: randomUUID(), name: "x" }],
      0,
    );
    expect(missing.statusCode).toBe(400);
    expect(pipelineInvalidSchema.parse(missing.json()).step).toMatchObject({ stepIndex: 0 });
    const badStep = { type: "computed", id: randomUUID(), name: "Bad", expression: "[visits] *" };
    const bad = await save(session, id, [steps[0] ?? {}, badStep], 0);
    expect(bad.statusCode).toBe(400);
    expect(pipelineInvalidSchema.parse(bad.json()).step).toMatchObject({
      stepId: badStep.id,
      stepIndex: 1,
      message: "The expression is incomplete.",
    });
    const malformed = await save(session, id, [{ type: "filter", id: "not-a-uuid" }], 0);
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ error: "invalid_input" });

    const stored = await db.dataset.findUniqueOrThrow({ where: { id } });
    expect(stored).toMatchObject({ pipeline: [], pipelineVersion: 0, revision: 1 });
    // Nothing was broadcast for the refusals: the next save is the first update heard.
    expect((await save(session, id, steps, 0)).statusCode).toBe(200);
    await vi.waitFor(() => expect(watcher.updates).toHaveLength(1));
    expect(watcher.updates[0]?.payload.datasetRevision).toBe(2);
  });

  it("refuses a save from an older pipeline version with the current steps", async () => {
    const { session, workspaceId } = await workspace("pipeline-stale");
    const { id, column } = await dataset(session, workspaceId);
    const editor = await member(workspaceId, "editor");
    const mine = northSteps(column);
    expect((await save(session, id, mine, 0)).statusCode).toBe(200);

    const theirs = [
      { type: "sort", id: randomUUID(), keys: [{ columnId: column("visits"), direction: "desc" }] },
    ];
    const stale = await save(editor.session, id, theirs, 0);
    expect(stale.statusCode).toBe(409);
    expect(pipelineChangedSchema.parse(stale.json())).toMatchObject({
      pipeline: mine,
      pipelineVersion: 1,
    });
    // From the current version, it goes through.
    expect((await save(editor.session, id, theirs, 1)).statusCode).toBe(200);
  });
});

describe("the output cache", () => {
  const output = (rows: number) => ({
    ok: true as const,
    columns: [],
    rows: Array.from({ length: rows }, (_, i) => ({ id: String(i), data: {} })),
  });

  it("drops the least recently used entry past its size, and a dataset's older revisions", () => {
    // Entries are measured by their serialized UTF-8 size.
    const one = Buffer.byteLength(JSON.stringify(output(10)), "utf8");
    const cache = new OutputCache(one * 2);
    cache.set("a", 1, "h", output(10));
    cache.set("b", 1, "h", output(10));
    expect(cache.get("a", 1, "h")).toBeDefined(); // a is now the most recently used
    cache.set("c", 1, "h", output(10));
    expect(cache.get("b", 1, "h")).toBeUndefined();
    expect(cache.get("a", 1, "h")).toBeDefined();
    expect(cache.get("c", 1, "h")).toBeDefined();

    cache.set("a", 2, "h", output(1));
    expect(cache.get("a", 1, "h")).toBeUndefined();
    expect(cache.get("a", 2, "h")).toBeDefined();
    // Other steps on the same revision are kept apart.
    expect(cache.get("a", 2, "other")).toBeUndefined();

    // An output bigger than the whole cache is not kept.
    cache.set("big", 1, "h", output(1000));
    expect(cache.get("big", 1, "h")).toBeUndefined();
    expect(cache.size).toBe(2);
  });

  it("measures text by its UTF-8 bytes, not its characters", () => {
    const text = (value: string) => ({
      ok: true as const,
      columns: [],
      rows: [{ id: "r", data: { c: value } }],
    });
    // "é" is one character and two UTF-8 bytes: 50 of them fit by characters, not by bytes.
    const ascii = Buffer.byteLength(JSON.stringify(text("e".repeat(50))), "utf8");
    const cache = new OutputCache(ascii + 10);
    cache.set("a", 1, "h", text("e".repeat(50)));
    expect(cache.get("a", 1, "h")).toBeDefined();
    cache.set("b", 1, "h", text("é".repeat(50)));
    expect(cache.get("b", 1, "h")).toBeUndefined();
  });
});
