import { randomUUID } from "node:crypto";
import {
  datasetChangedSchema,
  importConfirmResponseSchema,
  importConfirmationRequiredSchema,
  type DatasetUpdatedPayload,
  type OpSubmitAck,
  type UploadPreviewResponse,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import type { DatasetReplace } from "../datasets/replaceHook.js";
import { readDatasetSnapshot } from "../datasets/snapshots.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { codes, uploadHelpers } from "../test/uploads.js";

// Confirming an upload (V-DATA-01-1, V-DATA-02-1, V-DATA-03-1 confirm part, V-DATA-04-2,
// V-DATA-04-3 server part, V-COL-04-3 `dataset.replace` part): a new dataset or replaced data in
// one transaction, losses acknowledged first, the checkpoint hook before a replace, and
// `dataset:updated` after commit.

const db = createDb(process.env.DATABASE_URL ?? "");

/** Each call of the checkpoint hook, with the dataset as the hook saw it. */
const hookCalls: { change: DatasetReplace; revision: number; rowCount: number }[] = [];
let failHook = false;

const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  uploadLimit: { burst: 1000, perSecond: 1000 },
  beforeDatasetReplace: async (tx, change) => {
    const dataset = await tx.dataset.findUniqueOrThrow({
      where: { id: change.datasetId },
      select: { revision: true, rowCount: true },
    });
    hookCalls.push({ change, ...dataset });
    if (failHook) throw new Error("checkpoint failed");
    return [];
  },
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

/** The suggested types, as a confirm that accepts them sends them. */
const asSuggested = (upload: Upload) =>
  upload.columns.map((column) =>
    column.dateOrder == null
      ? { type: column.type }
      : { type: column.type, dateOrder: column.dateOrder },
  );

function call(session: string, method: "POST" | "PATCH" | "GET", path: string, payload?: object) {
  return injectWithCsrf(app, {
    method,
    url: path,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: session },
  });
}

const confirm = (session: string, uploadId: string, payload: object) =>
  call(session, "POST", `/api/uploads/${uploadId}/confirm`, payload);

/** Uploads `content` and confirms it as suggested, expecting success. */
async function imported(
  session: string,
  workspaceId: string,
  fileName: string,
  content?: string,
  extra: object = {},
) {
  const upload = await preview(
    session,
    workspaceId,
    fileName,
    content === undefined ? undefined : Buffer.from(content),
  );
  const response = await confirm(session, upload.id, { columns: asSuggested(upload), ...extra });
  expect(response.statusCode, response.body).toBe("replaceDatasetId" in extra ? 200 : 201);
  return importConfirmResponseSchema.parse(response.json());
}

async function chartOn(session: string, workspaceId: string, datasetId: string) {
  const response = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    datasetId,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ chart: { id: string } }>().chart.id;
}

/** A member of `workspaceId` with `role`. */
async function member(workspaceId: string, role: "viewer" | "editor") {
  const user = await register(role);
  await db.membership.create({ data: { workspaceId, userId: user.userId, role } });
  return user;
}

/** A socket joined to the chart that records `dataset:updated`. */
async function watch(session: string, chartId: string) {
  const socket = await openSocket(url, { session });
  sockets.push(socket);
  const updates: DatasetUpdatedPayload[] = [];
  socket.on("dataset:updated", (payload: DatasetUpdatedPayload) => updates.push(payload));
  expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  return { socket, updates };
}

async function rowsOf(datasetId: string) {
  const rows = await db.datasetRow.findMany({
    where: { datasetId },
    orderBy: [{ position: "asc" }, { rowId: "asc" }],
  });
  return rows.map((row) => row.data as Record<string, unknown>);
}

/** A row's values by column name. */
function byName(columns: { id: string; name: string }[], data: Record<string, unknown>) {
  return Object.fromEntries(columns.map((column) => [column.name, data[column.id]]));
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("confirming a new dataset", () => {
  it("creates a dataset with server-assigned IDs, typed cells, a snapshot, and a report", async () => {
    const { session, workspaceId, userId } = await workspace("confirm-create");
    const upload = await preview(session, workspaceId, "valid.csv");
    const response = await confirm(session, upload.id, { columns: asSuggested(upload) });
    expect(response.statusCode).toBe(201);
    const { dataset, report } = importConfirmResponseSchema.parse(response.json());
    expect(dataset).toMatchObject({ name: "valid", revision: 1, rowCount: 120 });
    expect(dataset.columns.map(({ name, type }) => [name, type])).toEqual([
      ["date", "date"],
      ["region", "string"],
      ["visits", "number"],
      ["conversion", "number"],
      ["active", "boolean"],
    ]);
    expect(new Set(dataset.columns.map((column) => column.id)).size).toBe(5);
    expect(report).toMatchObject({ status: "succeeded", fileName: "valid.csv", issues: [] });

    const rows = await rowsOf(dataset.id);
    expect(rows).toHaveLength(120);
    expect(byName(dataset.columns, rows[0] ?? {})).toEqual({
      date: "2024-01-01",
      region: "North",
      visits: 100,
      conversion: 0,
      active: true,
    });
    expect(byName(dataset.columns, rows[3] ?? {}).region).toBe("East, coastal");
    expect(byName(dataset.columns, rows[17] ?? {}).active).toBe(false);

    const snapshot = await readDatasetSnapshot(db, dataset.id, 1);
    expect(snapshot).toMatchObject({ revision: 1, reason: "import" });
    expect(snapshot?.rows).toHaveLength(120);
    expect(await db.importReport.findUniqueOrThrow({ where: { id: report.id } })).toMatchObject({
      datasetId: dataset.id,
      status: "succeeded",
      createdById: userId,
    });

    // A retry of the same request, its response lost, gets the same answer and imports nothing
    // again. The upload keeps a receipt instead of its cells; other choices are refused.
    const retry = await confirm(session, upload.id, { columns: asSuggested(upload) });
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(response.json());
    expect(await db.dataset.count({ where: { workspaceId, sourceType: "upload" } })).toBe(1);
    expect(await db.importReport.count({ where: { datasetId: dataset.id } })).toBe(1);
    const receipt = await db.pendingUpload.findUniqueOrThrow({ where: { id: upload.id } });
    expect(receipt.cells).toHaveLength(0);
    const other = await confirm(session, upload.id, {
      columns: upload.columns.map(() => ({ type: "string" })),
    });
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ error: "already_confirmed", datasetId: dataset.id });
    await chartOn(session, workspaceId, dataset.id);
  });

  it("takes the editor's name and types, and imports JSON and Excel uploads too", async () => {
    const { session, workspaceId } = await workspace("confirm-types");
    const upload = await preview(session, workspaceId, "valid.csv");
    const text = await confirm(session, upload.id, {
      name: "  Visits 2024 ",
      columns: upload.columns.map(() => ({ type: "string" })),
    });
    const { dataset } = importConfirmResponseSchema.parse(text.json());
    expect(dataset.name).toBe("Visits 2024");
    expect(byName(dataset.columns, (await rowsOf(dataset.id))[0] ?? {})).toMatchObject({
      visits: "100",
      active: "true",
    });

    const json = await imported(session, workspaceId, "rows.json");
    expect(json.dataset.rowCount).toBe(3);
    const excel = await imported(session, workspaceId, "book.xlsx");
    expect(byName(excel.dataset.columns, (await rowsOf(excel.dataset.id))[0] ?? {})).toEqual({
      date: "2024-01-15",
      region: "North",
      units: 1,
      total: 2,
      paid: true,
      sum: 99,
    });
    expect(codes(excel.report.issues)).toEqual(["formula_values"]);
  });

  it("refuses losses until each is acknowledged, then imports as partial with a report", async () => {
    const { session, workspaceId } = await workspace("confirm-partial");
    const upload = await preview(session, workspaceId, "bad-types.csv");
    const columns = asSuggested(upload);
    expect(columns.map((column) => column.type)).toEqual(["string", "number", "boolean"]);

    const none = await confirm(session, upload.id, { columns });
    expect(none.statusCode).toBe(409);
    const conflict = importConfirmationRequiredSchema.parse(none.json());
    expect(conflict.issues.map((issue) => [issue.code, issue.column])).toEqual([
      ["extra_values", undefined],
      ["type_mismatch", "amount"],
    ]);
    const one = await confirm(session, upload.id, {
      columns,
      acknowledge: [{ code: "type_mismatch", column: "amount" }],
    });
    expect(codes(importConfirmationRequiredSchema.parse(one.json()).issues)).toEqual([
      "extra_values",
    ]);
    expect(await db.pendingUpload.count({ where: { id: upload.id } })).toBe(1);

    const done = await confirm(session, upload.id, {
      columns,
      acknowledge: [{ code: "type_mismatch", column: "amount" }, { code: "extra_values" }],
    });
    expect(done.statusCode).toBe(201);
    const { dataset, report } = importConfirmResponseSchema.parse(done.json());
    expect(report.status).toBe("partial");
    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "type_mismatch", column: "amount", rows: [3] }),
        expect.objectContaining({ code: "extra_values", rows: [12] }),
        expect.objectContaining({ code: "short_rows", rows: [11] }),
      ]),
    );
    const rows = (await rowsOf(dataset.id)).map((row) => byName(dataset.columns, row));
    expect(rows[2]).toEqual({ item: "c", amount: null, ok: true });
    expect(rows[10]).toEqual({ item: "k", amount: 11, ok: null });
    expect(rows[11]).toEqual({ item: "l", amount: 12, ok: true });

    // As text, "n/a" fits: only the dropped value needs confirming.
    const again = await preview(session, workspaceId, "bad-types.csv");
    const asText = await confirm(session, again.id, {
      columns: [{ type: "string" }, { type: "string" }, { type: "boolean" }],
      acknowledge: [{ code: "extra_values" }],
    });
    expect(asText.statusCode).toBe(201);
    const kept = importConfirmResponseSchema.parse(asText.json()).dataset;
    expect(byName(kept.columns, (await rowsOf(kept.id))[2] ?? {}).amount).toBe("n/a");

    const renamed = await imported(session, workspaceId, "duplicate-headers.csv");
    expect(renamed.dataset.columns.map((column) => column.name)).toEqual([
      "name",
      "column_2",
      "name_2",
      "value",
    ]);
    expect(renamed.report.status).toBe("partial");
    expect(renamed.report.issues.map((issue) => [issue.code, issue.column])).toEqual([
      ["header_renamed", "column_2"],
      ["header_renamed", "name_2"],
    ]);
  });

  it("needs a date order for slash dates, then stores dates and booleans the grid can edit", async () => {
    const { session, workspaceId } = await workspace("confirm-dates");
    const upload = await preview(
      session,
      workspaceId,
      "dates.csv",
      Buffer.from("when,flag\n03/04/2024,TRUE\n05/06/2024,false\n2024-07-08,True\n"),
    );
    expect(upload.columns).toEqual([
      { name: "when", type: "date", dateOrder: null },
      { name: "flag", type: "boolean" },
    ]);
    const unordered = await confirm(session, upload.id, {
      columns: [{ type: "date" }, { type: "boolean" }],
    });
    expect(unordered.statusCode).toBe(400);
    expect(unordered.json()).toMatchObject({
      fields: { "columns.0.dateOrder": expect.any(String) },
    });

    const response = await confirm(session, upload.id, {
      columns: [{ type: "date", dateOrder: "mdy" }, { type: "boolean" }],
    });
    expect(response.statusCode).toBe(201);
    const { dataset, report } = importConfirmResponseSchema.parse(response.json());
    expect(report.issues).toEqual([
      {
        code: "date_order",
        severity: "note",
        column: "when",
        message: 'Slash dates in "when" were read as month/day/year.',
      },
    ]);
    const rows = await rowsOf(dataset.id);
    expect(rows.map((row) => byName(dataset.columns, row))).toEqual([
      { when: "2024-03-04", flag: true },
      { when: "2024-05-06", flag: false },
      { when: "2024-07-08", flag: true },
    ]);

    // Cell edits check the new types: a boolean, a real date, and nothing else.
    const chartId = await chartOn(session, workspaceId, dataset.id);
    const { socket } = await watch(session, chartId);
    const [when, flag] = dataset.columns.map((column) => column.id) as [string, string];
    const rowId = (
      await db.datasetRow.findFirstOrThrow({
        where: { datasetId: dataset.id },
        orderBy: { position: "asc" },
      })
    ).rowId;
    const setCell = (columnId: string, value: unknown) =>
      socket.emitWithAck("op:submit", {
        opId: randomUUID(),
        chartId,
        scope: "dataset",
        baseRevision: 1,
        kind: "setCell",
        target: { datasetId: dataset.id, rowId, columnId },
        value,
      }) as Promise<OpSubmitAck>;
    expect(await setCell(flag, false)).toMatchObject({ ok: true });
    expect(await setCell(when, "2024-02-29")).toMatchObject({ ok: true });
    for (const [columnId, value] of [
      [flag, "yes"],
      [flag, 1],
      [when, "2023-02-29"],
      [when, "03/04/2024"],
      [when, true],
    ] as const) {
      expect(await setCell(columnId, value), String(value)).toMatchObject({
        ok: false,
        code: "invalid",
      });
    }
    expect(byName(dataset.columns, (await rowsOf(dataset.id))[0] ?? {})).toEqual({
      when: "2024-02-29",
      flag: false,
    });
  });

  it("answers bad requests, expired and unknown uploads, and other users' uploads", async () => {
    const { session, workspaceId } = await workspace("confirm-invalid");
    const upload = await preview(session, workspaceId, "valid.csv");
    const columns = asSuggested(upload);
    const invalid: object[] = [
      { columns: columns.slice(1) },
      { columns, name: "x", replaceDatasetId: randomUUID(), expectedDatasetRevision: 1 },
      { columns, replaceDatasetId: randomUUID() },
      { columns, expectedDatasetRevision: 1 },
      { columns, replaceDatasetId: randomUUID(), expectedDatasetRevision: 0 },
      { columns, name: "   " },
      { columns, extra: true },
      { columns: [{ type: "text" }] },
    ];
    for (const payload of invalid) {
      const response = await confirm(session, upload.id, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await confirm(session, randomUUID(), { columns })).statusCode).toBe(404);
    expect((await confirm(session, "not-an-id", { columns })).statusCode).toBe(404);

    // Another editor of the workspace cannot confirm it, and the uploader cannot once demoted.
    const editor = await member(workspaceId, "editor");
    expect((await confirm(editor.session, upload.id, { columns })).statusCode).toBe(404);
    const mine = await preview(editor.session, workspaceId, "valid.csv");
    await db.membership.update({
      where: { workspaceId_userId: { workspaceId, userId: editor.userId } },
      data: { role: "viewer" },
    });
    expect((await confirm(editor.session, mine.id, { columns })).statusCode).toBe(403);

    await db.pendingUpload.update({
      where: { id: upload.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await confirm(session, upload.id, { columns });
    expect(expired.statusCode).toBe(410);
    expect(expired.json()).toMatchObject({ error: "upload_expired" });
    // 410 while the record exists; a new upload clears expired ones, and then it is unknown.
    expect((await confirm(session, upload.id, { columns })).statusCode).toBe(410);
    await preview(session, workspaceId, "valid.csv");
    expect((await confirm(session, upload.id, { columns })).statusCode).toBe(404);
    expect(await db.dataset.count({ where: { workspaceId, sourceType: "upload" } })).toBe(0);
  });
});

describe("Replace data", () => {
  it("checkpoints every bound chart first, keeps same-named column IDs, and broadcasts after commit", async () => {
    const { session, workspaceId } = await workspace("replace");
    const original = (await imported(session, workspaceId, "valid.csv")).dataset;
    const first = await chartOn(session, workspaceId, original.id);
    const second = await chartOn(session, workspaceId, original.id);
    const viewer = await member(workspaceId, "viewer");
    const watchers = [await watch(viewer.session, first), await watch(session, second)];
    // A chart on other data that compares with this dataset.
    const sample = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
      type: "bar",
    });
    const comparing = sample.json<{ chart: { id: string } }>().chart.id;
    await db.chart.update({
      where: { id: comparing },
      data: { config: { comparison: { datasetId: original.id } } },
    });
    const compared: unknown[] = [];
    const beside = await watch(viewer.session, comparing);
    beside.socket.on("comparison:updated", (payload: unknown) => compared.push(payload));
    const calls = hookCalls.length;

    const { dataset, report } = await imported(
      session,
      workspaceId,
      "new.csv",
      "visits,region,notes\n5,Far North,first\n6,Far South,second\n",
      { replaceDatasetId: original.id, expectedDatasetRevision: 1 },
    );
    expect(dataset).toMatchObject({ id: original.id, name: "valid", revision: 2, rowCount: 2 });
    const idOf = (columns: { id: string; name: string }[], name: string) =>
      columns.find((column) => column.name === name)?.id;
    expect(idOf(dataset.columns, "visits")).toBe(idOf(original.columns, "visits"));
    expect(idOf(dataset.columns, "region")).toBe(idOf(original.columns, "region"));
    expect(original.columns.map((column) => column.id)).not.toContain(
      idOf(dataset.columns, "notes"),
    );

    // The hook ran once, before the change: the dataset was still at revision 1 with 120 rows.
    expect(hookCalls.slice(calls)).toEqual([
      {
        change: {
          datasetId: original.id,
          chartIds: expect.arrayContaining([first, second]) as string[],
          reason: "import",
        },
        revision: 1,
        rowCount: 120,
      },
    ]);
    expect(hookCalls[calls]?.change.chartIds).toHaveLength(2);

    // Every viewer of a bound chart hears of it, once the new revision is committed.
    for (const { updates } of watchers) {
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toEqual({ datasetId: original.id, datasetRevision: 2, reason: "import" });
    }
    await vi.waitFor(() =>
      expect(compared).toEqual([{ datasetId: original.id, datasetRevision: 2 }]),
    );
    expect(beside.updates).toEqual([]);
    expect((await rowsOf(original.id)).map((row) => byName(dataset.columns, row))).toEqual([
      { visits: 5, region: "Far North", notes: "first" },
      { visits: 6, region: "Far South", notes: "second" },
    ]);
    expect((await readDatasetSnapshot(db, original.id, 2))?.rows).toHaveLength(2);
    expect(await db.importReport.findUniqueOrThrow({ where: { id: report.id } })).toMatchObject({
      datasetId: original.id,
      status: "succeeded",
    });
    const chart = await call(viewer.session, "GET", `/api/charts/${first}`);
    expect(chart.json()).toMatchObject({ datasetRevision: 2, rows: [{}, {}] });
  });

  it("rolls everything back and sends nothing when the checkpoint fails", async () => {
    const { session, workspaceId } = await workspace("replace-fails");
    const original = (await imported(session, workspaceId, "valid.csv")).dataset;
    const chartId = await chartOn(session, workspaceId, original.id);
    const { updates } = await watch(session, chartId);
    const upload = await preview(session, workspaceId, "new.csv", Buffer.from("visits\n1\n"));
    const payload = {
      columns: asSuggested(upload),
      replaceDatasetId: original.id,
      expectedDatasetRevision: 1,
    };

    failHook = true;
    try {
      expect((await confirm(session, upload.id, payload)).statusCode).toBe(500);
    } finally {
      failHook = false;
    }
    const unchanged = await db.dataset.findUniqueOrThrow({ where: { id: original.id } });
    expect(unchanged).toMatchObject({ revision: 1, rowCount: 120 });
    expect(await db.pendingUpload.count({ where: { id: upload.id } })).toBe(1);
    await pause(200);
    expect(updates).toEqual([]);

    // The upload is still there to confirm once the checkpoint works.
    expect((await confirm(session, upload.id, payload)).statusCode).toBe(200);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]?.datasetRevision).toBe(2);
  });

  it("needs dataset.replace, which a chart edit override never grants (D1)", async () => {
    const { session, workspaceId } = await workspace("replace-denied");
    const original = (await imported(session, workspaceId, "valid.csv")).dataset;
    const other = (await imported(session, workspaceId, "rows.json")).dataset;
    const chartId = await chartOn(session, workspaceId, original.id);

    // An editor uploads, then becomes a viewer who may edit this one chart.
    const editor = await member(workspaceId, "editor");
    const upload = await preview(editor.session, workspaceId, "new.csv", Buffer.from("a\n1\n"));
    await db.membership.update({
      where: { workspaceId_userId: { workspaceId, userId: editor.userId } },
      data: { role: "viewer" },
    });
    await db.chartAccess.create({ data: { chartId, userId: editor.userId, level: "edit" } });
    const calls = hookCalls.length;
    const denied = await confirm(editor.session, upload.id, {
      columns: asSuggested(upload),
      replaceDatasetId: original.id,
      expectedDatasetRevision: 1,
    });
    expect(denied.statusCode).toBe(403);
    expect(await db.dataset.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({
      revision: 1,
      rowCount: 120,
    });
    expect(await db.pendingUpload.count({ where: { id: upload.id } })).toBe(1);
    expect(hookCalls).toHaveLength(calls);
    // The override does let them switch the chart they may edit to another dataset.
    const switched = await call(editor.session, "PATCH", `/api/charts/${chartId}`, {
      datasetId: other.id,
    });
    expect(switched.statusCode).toBe(200);
  });

  it("finds only datasets of the upload's workspace, and refuses read-only ones", async () => {
    const { session, workspaceId } = await workspace("replace-targets");
    const elsewhere = await workspace("replace-elsewhere");
    const theirs = (await imported(elsewhere.session, elsewhere.workspaceId, "valid.csv")).dataset;
    const mine = (await imported(session, workspaceId, "valid.csv")).dataset;
    await db.dataset.update({ where: { id: mine.id }, data: { readOnly: true } });
    const upload = await preview(session, workspaceId, "new.csv", Buffer.from("a\n1\n"));
    const columns = asSuggested(upload);

    const foreign = await confirm(session, upload.id, {
      columns,
      replaceDatasetId: theirs.id,
      expectedDatasetRevision: 1,
    });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json()).toMatchObject({ fields: { replaceDatasetId: expect.any(String) } });
    const locked = await confirm(session, upload.id, {
      columns,
      replaceDatasetId: mine.id,
      expectedDatasetRevision: 1,
    });
    expect(locked.statusCode).toBe(409);
    expect(locked.json()).toMatchObject({ error: "read_only" });
    expect(await db.dataset.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({
      revision: 1,
    });
    expect(await db.pendingUpload.count({ where: { id: upload.id } })).toBe(1);
  });

  it("refuses a stale replace with 409, keeping the upload for a confirm against the latest revision", async () => {
    const { session, workspaceId } = await workspace("replace-stale");
    const original = (await imported(session, workspaceId, "valid.csv")).dataset;
    const reviewed = await preview(session, workspaceId, "mine.csv", Buffer.from("visits\n1\n"));
    // Someone else replaces the data after this editor reviewed revision 1.
    await imported(session, workspaceId, "theirs.csv", "visits\n2\n", {
      replaceDatasetId: original.id,
      expectedDatasetRevision: 1,
    });
    const calls = hookCalls.length;
    const payload = { columns: asSuggested(reviewed), replaceDatasetId: original.id };

    const stale = await confirm(session, reviewed.id, { ...payload, expectedDatasetRevision: 1 });
    expect(stale.statusCode).toBe(409);
    expect(datasetChangedSchema.parse(stale.json())).toMatchObject({
      error: "dataset_changed",
      datasetRevision: 2,
    });
    expect(hookCalls).toHaveLength(calls);
    expect(await db.dataset.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({
      revision: 2,
    });
    const kept = await db.pendingUpload.findUniqueOrThrow({ where: { id: reviewed.id } });
    expect(kept.receipt).toBeNull();
    expect(kept.cells.length).toBeGreaterThan(0);

    // After reviewing revision 2, the same upload replaces it.
    const fresh = await confirm(session, reviewed.id, { ...payload, expectedDatasetRevision: 2 });
    expect(fresh.statusCode).toBe(200);
    expect(importConfirmResponseSchema.parse(fresh.json()).dataset.revision).toBe(3);
  });

  it("answers a retried replace from its receipt: one revision, one report, one broadcast", async () => {
    const { session, workspaceId } = await workspace("replace-retry");
    const original = (await imported(session, workspaceId, "valid.csv")).dataset;
    const chartId = await chartOn(session, workspaceId, original.id);
    const { updates } = await watch(session, chartId);
    const upload = await preview(session, workspaceId, "new.csv", Buffer.from("visits\n1\n"));
    const payload = {
      columns: asSuggested(upload),
      replaceDatasetId: original.id,
      expectedDatasetRevision: 1,
    };
    const calls = hookCalls.length;

    const first = await confirm(session, upload.id, payload);
    expect(first.statusCode).toBe(200);
    // The response was lost; the client sends the same request again, keys in another order.
    const retry = await confirm(session, upload.id, {
      expectedDatasetRevision: 1,
      replaceDatasetId: original.id,
      columns: payload.columns,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());

    expect(await db.dataset.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({
      revision: 2,
      rowCount: 1,
    });
    expect(await db.importReport.count({ where: { datasetId: original.id } })).toBe(2);
    expect(hookCalls).toHaveLength(calls + 1);
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    await pause(200);
    expect(updates).toHaveLength(1);
  });

  it("keeps same-named column IDs and lists the chart mappings a replace breaks", async () => {
    const { session, workspaceId } = await workspace("replace-mappings");
    const original = (await imported(session, workspaceId, "valid.csv")).dataset;
    const id = (name: string) => original.columns.find((column) => column.name === name)?.id ?? "";
    const mapped = await chartOn(session, workspaceId, original.id);
    await db.chart.update({
      where: { id: mapped },
      data: {
        title: "Visits by region",
        config: {
          encoding: { x: id("region"), y: [id("visits")], series: id("active") },
          filters: { shared: [{ columnId: id("date"), op: "isEmpty" }] },
        },
      },
    });
    // A chart with nothing mapped has nothing to redo.
    await chartOn(session, workspaceId, original.id);

    // "visits" is now text, "region" and "date" are gone, "active" is still there.
    const { affectedCharts, dataset } = await imported(
      session,
      workspaceId,
      "new.csv",
      "visits,active\nmany,true\nfew,false\n",
      { replaceDatasetId: original.id, expectedDatasetRevision: 1 },
    );
    expect(dataset.columns.find((column) => column.name === "visits")).toEqual({
      id: id("visits"),
      name: "visits",
      type: "string",
    });
    expect(affectedCharts).toEqual([
      {
        id: mapped,
        title: "Visits by region",
        mappings: [
          { field: "encoding.x", columnId: id("region"), reason: "missing" },
          { field: "encoding.y", columnId: id("visits"), reason: "type" },
          { field: "filters.shared", columnId: id("date"), reason: "missing" },
        ],
      },
    ]);
  });
});

describe("switching a chart's dataset", () => {
  it("checkpoints the chart, advances its revision, and tells its viewers after commit", async () => {
    const { session, workspaceId } = await workspace("switch");
    const from = (await imported(session, workspaceId, "valid.csv")).dataset;
    const to = (await imported(session, workspaceId, "rows.json")).dataset;
    const chartId = await chartOn(session, workspaceId, from.id);
    const { updates } = await watch(session, chartId);
    const before = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    const calls = hookCalls.length;

    const response = await call(session, "PATCH", `/api/charts/${chartId}`, { datasetId: to.id });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ chart: { id: chartId, dataset: { id: to.id } } });
    expect(hookCalls.slice(calls)).toEqual([
      {
        change: { datasetId: from.id, chartIds: [chartId], reason: "switch" },
        revision: 1,
        rowCount: 120,
      },
    ]);
    const after = await db.chart.findUniqueOrThrow({ where: { id: chartId } });
    expect(after).toMatchObject({ datasetId: to.id, revision: before.revision + 1 });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toEqual({ datasetId: to.id, datasetRevision: 1, reason: "switch", chartId });
    expect((await call(session, "GET", `/api/charts/${chartId}`)).json()).toMatchObject({
      chart: { dataset: { id: to.id } },
      rows: [{}, {}, {}],
    });

    // The same dataset again changes nothing.
    const same = await call(session, "PATCH", `/api/charts/${chartId}`, { datasetId: to.id });
    expect(same.statusCode).toBe(200);
    expect(hookCalls).toHaveLength(calls + 1);
    await pause(200);
    expect(updates).toHaveLength(1);
  });

  it("needs chart.edit and a dataset of the chart's workspace", async () => {
    const { session, workspaceId } = await workspace("switch-denied");
    const from = (await imported(session, workspaceId, "valid.csv")).dataset;
    const chartId = await chartOn(session, workspaceId, from.id);
    const elsewhere = await workspace("switch-elsewhere");
    const theirs = (await imported(elsewhere.session, elsewhere.workspaceId, "rows.json")).dataset;
    const viewer = await member(workspaceId, "viewer");
    const path = `/api/charts/${chartId}`;

    expect((await call(viewer.session, "PATCH", path, { datasetId: from.id })).statusCode).toBe(
      403,
    );
    expect(
      (await call(elsewhere.session, "PATCH", path, { datasetId: theirs.id })).statusCode,
    ).toBe(404);
    const foreign = await call(session, "PATCH", path, { datasetId: theirs.id });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json()).toMatchObject({ fields: { datasetId: expect.any(String) } });
    for (const payload of [{}, { datasetId: "x" }, { datasetId: from.id, title: "t" }]) {
      expect((await call(session, "PATCH", path, payload)).statusCode).toBe(400);
    }
    expect(await db.chart.findUniqueOrThrow({ where: { id: chartId } })).toMatchObject({
      datasetId: from.id,
    });
  });

  it("loads a dataset with a lower revision as a full snapshot, and lists mappings to redo", async () => {
    const { session, workspaceId } = await workspace("switch-lower");
    const from = (await imported(session, workspaceId, "valid.csv")).dataset;
    for (const revision of [1, 2]) {
      await imported(session, workspaceId, "more.csv", "region,visits\nNorth,1\n", {
        replaceDatasetId: from.id,
        expectedDatasetRevision: revision,
      });
    }
    const to = (await imported(session, workspaceId, "rows.json")).dataset;
    const region = from.columns.find((column) => column.name === "region")?.id ?? "";
    const chartId = await chartOn(session, workspaceId, from.id);
    await db.chart.update({
      where: { id: chartId },
      data: { config: { encoding: { x: region }, colorScheme: "teal" } },
    });
    const { socket, updates } = await watch(session, chartId);
    const snapshots: { chart: { dataset: { id: string } }; datasetRevision: number }[] = [];
    socket.on("chart:snapshot", (payload: (typeof snapshots)[number]) => snapshots.push(payload));
    const before = await db.chart.findUniqueOrThrow({ where: { id: chartId } });

    const response = await call(session, "PATCH", `/api/charts/${chartId}`, { datasetId: to.id });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      mappings: [{ field: "encoding.x", columnId: region, reason: "missing" }],
    });
    // Unrelated settings stay as they were.
    expect((await db.chart.findUniqueOrThrow({ where: { id: chartId } })).config).toEqual({
      encoding: { x: region },
      colorScheme: "teal",
    });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ datasetId: to.id, datasetRevision: 1 });

    // A client still holding the old dataset's revision 3 rejoins: it gets a full snapshot of
    // the new dataset at revision 1, never a replay.
    const sinceOld = await socket.emitWithAck("chart:join", {
      chartId,
      sinceRevision: before.revision,
      sinceDatasetRevision: 3,
    });
    expect(sinceOld).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThan(0));
    expect(snapshots.at(-1)).toMatchObject({
      chart: { dataset: { id: to.id } },
      datasetRevision: 1,
    });
  });
});
