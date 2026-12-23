import { randomUUID } from "node:crypto";
import {
  restorePlanSchema,
  versionListResponseSchema,
  versionSavedResponseSchema,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { readDatasetSnapshot } from "../datasets/snapshots.js";
import type { WorkspaceRole } from "../generated/prisma/enums.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { uploadHelpers } from "../test/uploads.js";

// Restoring a version (V-COL-04-1 to V-COL-04-3, PRD D1 and D60).

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const url = await listen(app);
const { register, workspace, preview } = uploadHelpers(app, db);
const sockets: Socket[] = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

type Method = "GET" | "POST" | "PUT" | "PATCH";
function call(session: string, method: Method, path: string, payload?: object) {
  const cookies = { [SESSION_COOKIE]: session };
  return method === "GET"
    ? app.inject({ method, url: path, cookies })
    : injectWithCsrf(app, { method, url: path, payload: payload ?? {}, cookies });
}

async function member(workspaceId: string, role: WorkspaceRole) {
  const user = await register(role);
  await db.membership.create({ data: { workspaceId, userId: user.userId, role } });
  return user;
}

const rowsOf = (datasetId: string) =>
  db.datasetRow.findMany({
    where: { datasetId },
    orderBy: { position: "asc" },
    select: { rowId: true, position: true, data: true },
  });
const datasetOf = (id: string) => db.dataset.findUniqueOrThrow({ where: { id } });
const chartOf = (id: string) => db.chart.findUniqueOrThrow({ where: { id } });

/** A chart, a joined socket, everything that socket hears, and ways to change and restore. */
async function open(session: string, workspaceId: string, datasetId?: string, title = "Visits") {
  const created = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    title,
    ...(datasetId === undefined ? {} : { datasetId }),
  });
  expect(created.statusCode, created.body).toBe(201);
  const { chart } = created.json<{ chart: { id: string; dataset: { id: string } } }>();
  const chartId = chart.id;
  const dataset = chart.dataset.id;
  const socket = await openSocket(url, { session });
  sockets.push(socket);
  const events: [string, unknown][] = [];
  socket.onAny((name: string, payload: unknown) => events.push([name, payload]));
  expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  events.length = 0;
  const submit = (op: object, baseRevision = 1_000) =>
    socket.emitWithAck("op:submit", {
      opId: randomUUID(),
      chartId,
      baseRevision,
      ...op,
    }) as Promise<{
      ok: boolean;
      code?: string;
    }>;
  const ok = async (op: object) => expect(await submit(op)).toMatchObject({ ok: true });
  const cell = (rowId: string, columnId: string, value: unknown) => ({
    scope: "dataset",
    kind: "setCell",
    target: { datasetId: dataset, rowId, columnId },
    value,
  });
  const title_ = (value: string) => ({ scope: "chart", kind: "setField", target: "title", value });
  return {
    chartId,
    datasetId: dataset,
    path: `/api/charts/${chartId}/versions`,
    socket,
    events,
    submit,
    cell,
    title: title_,
    setCell: (rowId: string, columnId: string, value: unknown) => ok(cell(rowId, columnId, value)),
    retitle: (value: string) => ok(title_(value)),
    deleteRow: (rowId: string) =>
      ok({
        scope: "dataset",
        kind: "deleteRow",
        target: { datasetId: dataset, rowId },
        value: null,
      }),
    save: async (label: string) => {
      const saved = await call(session, "POST", `/api/charts/${chartId}/versions`, { label });
      expect(saved.statusCode, saved.body).toBe(201);
    },
    versions: async () => {
      const listed = await call(session, "GET", `/api/charts/${chartId}/versions`);
      return versionListResponseSchema.parse(listed.json()).versions;
    },
    restore: async (number: number) => {
      const restored = await call(
        session,
        "POST",
        `/api/charts/${chartId}/versions/${number}/restore`,
      );
      expect(restored.statusCode, restored.body).toBe(200);
      return versionSavedResponseSchema.parse(restored.json()).version;
    },
    plan: async (number: number) => {
      const plan = await call(session, "GET", `/api/charts/${chartId}/versions/${number}/restore`);
      expect(plan.statusCode, plan.body).toBe(200);
      return restorePlanSchema.parse(plan.json());
    },
  };
}

async function scene(label: string) {
  const owner = await workspace(label);
  const x = await open(owner.session, owner.workspaceId);
  const rows = await rowsOf(x.datasetId);
  const columns = (await datasetOf(x.datasetId)).columns as { id: string }[];
  const row = (at: number) => rows[at]?.rowId ?? "";
  return { ...owner, x, rows, row, month: columns[0]?.id ?? "", visits: columns[1]?.id ?? "" };
}

describe("restoring a version", () => {
  it("saves the current chart, brings back settings and data, and keeps all history", async () => {
    const s = await scene("keeps");
    const { x } = s;
    await x.setCell(s.row(0), s.visits, 200);
    await x.retitle("Second");
    await x.save("two");
    const second = await rowsOf(x.datasetId);
    for (const [at, name] of ["three", "four", "five"].entries()) {
      await x.setCell(s.row(at), s.visits, 900 + at);
      await x.save(name);
    }
    await x.retitle("Newest");
    await x.deleteRow(s.row(3));
    await vi.waitFor(() =>
      expect(x.events.filter(([name]) => name === "op:applied")).toHaveLength(7),
    );
    x.events.length = 0;
    expect(await x.plan(2)).toMatchObject({ data: "replace", otherCharts: [], hiddenCharts: 0 });

    const before = await chartOf(x.chartId);
    const entry = await x.restore(2);
    expect(entry).toMatchObject({
      number: 7,
      kind: "restore",
      restoredFromVersion: 2,
      savedBy: { id: s.userId, name: "keeps tester" },
      summary: { settings: ["title"], data: "restore" },
    });
    const versions = await x.versions();
    expect(versions.map(({ number, kind, label }) => [number, kind, label])).toEqual([
      [7, "restore", null],
      [6, "forced", null],
      [5, "named", "five"],
      [4, "named", "four"],
      [3, "named", "three"],
      [2, "named", "two"],
      [1, "auto", null],
    ]);
    const chart = await chartOf(x.chartId);
    const revision = before.revision + 1;
    expect(chart).toMatchObject({
      title: "Second",
      datasetId: x.datasetId,
      revision,
      lastRestoreRevision: revision,
      sharedFiltersRevision: revision,
      comparisonRevision: revision,
      opsSinceVersion: 0,
    });
    // The dataset had no other chart, so the old rows are back in it, as a new revision.
    expect(await rowsOf(x.datasetId)).toEqual(second);
    const dataset = await datasetOf(x.datasetId);
    expect(dataset).toMatchObject({ revision: 7, lastRestoreRevision: 7, rowCount: 4 });
    expect((await readDatasetSnapshot(db, x.datasetId, 7))?.reason).toBe("restore");
    await vi.waitFor(() =>
      expect(x.events).toEqual([
        ["chart:version_created", { chartId: x.chartId, version: 6, kind: "forced", label: null }],
        ["chart:version_created", { chartId: x.chartId, version: 7, kind: "restore", label: null }],
        [
          "chart:restored",
          { chartId: x.chartId, version: 2, restoredBy: { id: s.userId, name: "keeps tester" } },
        ],
      ]),
    );
    // What was replaced can be restored in turn.
    await x.restore(6);
    expect(await chartOf(x.chartId)).toMatchObject({ title: "Newest" });
    expect(await rowsOf(x.datasetId)).toHaveLength(3);
  });

  it("leaves the data alone when it is still the version's", async () => {
    const s = await scene("settings");
    await s.x.retitle("Renamed");
    expect(await s.x.plan(1)).toMatchObject({ data: "keep" });
    await s.x.restore(1);
    expect(await chartOf(s.x.chartId)).toMatchObject({ title: "Visits" });
    expect(await datasetOf(s.x.datasetId)).toMatchObject({
      revision: 1,
      lastRestoreRevision: null,
    });
    // An edit of the data made before it still fits, and one of the settings does not.
    expect(await s.x.submit(s.x.cell(s.row(0), s.visits, 5), 1)).toMatchObject({ ok: true });
    expect(await s.x.submit(s.x.title("Late"), 1)).toMatchObject({ code: "stale_after_restore" });
  });

  it("brings back the transformation steps, and refuses steps saved from before", async () => {
    const s = await scene("steps");
    const pipeline = (steps: object[], basePipelineVersion: number) =>
      call(s.session, "PUT", `/api/datasets/${s.x.datasetId}/pipeline`, {
        steps,
        basePipelineVersion,
      });
    const sort = {
      id: randomUUID(),
      type: "sort",
      keys: [{ columnId: s.visits, direction: "asc" }],
    };
    expect((await pipeline([sort], 0)).statusCode).toBe(200);
    await s.x.save("sorted");
    expect((await pipeline([], 1)).statusCode).toBe(200);
    await s.x.restore(2);
    expect((await datasetOf(s.x.datasetId)).pipeline).toEqual([sort]);
    expect((await pipeline([], 2)).statusCode).toBe(409);
  });

  it("goes back to the dataset the chart had before a switch", async () => {
    const s = await scene("switched");
    const other = await open(s.session, s.workspaceId);
    const to = { datasetId: other.datasetId };
    expect((await call(s.session, "PATCH", `/api/charts/${s.x.chartId}`, to)).statusCode).toBe(200);
    await s.x.restore(1);
    expect(await chartOf(s.x.chartId)).toMatchObject({ datasetId: s.x.datasetId });
    // An edit aimed at the dataset the restore left is refused for that reason.
    const [row] = await rowsOf(other.datasetId);
    const late = await s.x.submit({
      ...s.x.cell(row?.rowId ?? "", s.visits, 1),
      target: { datasetId: other.datasetId, rowId: row?.rowId, columnId: s.visits },
    });
    expect(late).toMatchObject({ ok: false, code: "stale_after_restore" });
    expect(await rowsOf(other.datasetId)).toContainEqual(row);
  });

  it("refuses edits based on the chart or data from before it, and takes later ones", async () => {
    const s = await scene("stale");
    await s.x.setCell(s.row(0), s.visits, 200);
    await s.x.retitle("Changed");
    await s.x.restore(1);
    const title = s.x.title("Late");
    const cell = s.x.cell(s.row(0), s.visits, 999);
    expect(await s.x.submit(title, 1)).toMatchObject({ ok: false, code: "stale_after_restore" });
    expect(await s.x.submit(cell, 2)).toMatchObject({ ok: false, code: "stale_after_restore" });
    expect(await chartOf(s.x.chartId)).toMatchObject({ title: "Visits", revision: 2 });
    expect(await rowsOf(s.x.datasetId)).toEqual(s.rows);
    expect(await s.x.submit(title, 2)).toMatchObject({ ok: true });
    expect(await s.x.submit(cell, 3)).toMatchObject({ ok: true });
  });

  it("runs one after the other when two people restore at once", async () => {
    const s = await scene("together");
    await s.x.retitle("B");
    await s.x.save("b");
    await s.x.setCell(s.row(0), s.visits, 7);
    const numbers = (await Promise.all([s.x.restore(1), s.x.restore(2)])).map((v) => v.number);
    // The second one's forced version is skipped: the first restore was just saved.
    expect(numbers.sort()).toEqual([4, 5]);
    const [last] = await s.x.versions();
    const title = last?.restoredFromVersion === 1 ? "Visits" : "B";
    expect(await chartOf(s.x.chartId)).toMatchObject({ title, versionSeq: 5 });
  });
});

describe("a dataset that must not change", () => {
  it.each(["bound", "comparing"] as const)(
    "is left as it is when another chart is %s, and the data goes into a copy",
    async (use) => {
      const s = await scene(`shared-${use}`);
      const y = await open(
        s.session,
        s.workspaceId,
        use === "bound" ? s.x.datasetId : undefined,
        "Other",
      );
      if (use === "comparing") {
        await db.chart.update({
          where: { id: y.chartId },
          data: { config: { comparison: { datasetId: s.x.datasetId } } },
        });
      }
      await s.x.setCell(s.row(0), s.visits, 200);
      await s.x.deleteRow(s.row(1));
      await vi.waitFor(() => expect(y.events).toHaveLength(2));
      y.events.length = 0;
      const [shared, sharedRows, other] = [
        await datasetOf(s.x.datasetId),
        await rowsOf(s.x.datasetId),
        await chartOf(y.chartId),
      ];
      expect(await s.x.plan(1)).toEqual({
        data: "copy",
        datasetName: "Sample data",
        publicSource: false,
        otherCharts: [{ id: y.chartId, title: "Other" }],
        hiddenCharts: 0,
      });
      await s.x.restore(1);
      const { datasetId } = await chartOf(s.x.chartId);
      expect(datasetId).not.toBe(s.x.datasetId);
      expect(await datasetOf(datasetId)).toMatchObject({
        name: "Sample data (version 1)",
        sourceType: "copy",
        readOnly: false,
        workspaceId: s.workspaceId,
        rowCount: 4,
        columns: shared.columns,
      });
      expect(await rowsOf(datasetId)).toEqual(s.rows);
      expect(await datasetOf(s.x.datasetId)).toEqual(shared);
      expect(await rowsOf(s.x.datasetId)).toEqual(sharedRows);
      expect(await chartOf(y.chartId)).toEqual(other);
      // An edit from before the restore still names the shared dataset, and is refused.
      expect(await s.x.submit(s.x.cell(s.row(0), s.visits, 1), 3)).toMatchObject({
        code: "stale_after_restore",
      });
      expect(await rowsOf(s.x.datasetId)).toEqual(sharedRows);
      // Anything the restore had sent there would have arrived before this.
      await y.retitle("Still mine");
      expect(y.events.map(([name]) => name)).toEqual(["op:applied"]);
    },
  );

  it("is left as it is when it comes from a public source", async () => {
    const s = await scene("public");
    await s.x.setCell(s.row(0), s.visits, 200);
    await db.dataset.update({
      where: { id: s.x.datasetId },
      data: { readOnly: true, sourceType: "frankfurter" },
    });
    expect(await s.x.plan(1)).toMatchObject({ data: "copy", publicSource: true, otherCharts: [] });
    await s.x.restore(1);
    const { datasetId } = await chartOf(s.x.chartId);
    expect(await datasetOf(datasetId)).toMatchObject({ sourceType: "copy", readOnly: false });
    expect(await rowsOf(datasetId)).toEqual(s.rows);
    expect(await datasetOf(s.x.datasetId)).toMatchObject({ revision: 2, readOnly: true });
  });

  it("counts charts the caller cannot see without naming them", async () => {
    const s = await scene("hidden");
    const editor = await member(s.workspaceId, "editor");
    const y = await open(s.session, s.workspaceId, s.x.datasetId, "Secret");
    await db.chart.update({ where: { id: y.chartId }, data: { restricted: true } });
    await s.x.setCell(s.row(0), s.visits, 200);
    const plan = await call(editor.session, "GET", `${s.x.path}/1/restore`);
    expect(plan.json()).toMatchObject({ data: "copy", otherCharts: [], hiddenCharts: 1 });
    expect(plan.body).not.toContain("Secret");
  });
});

describe("comments", () => {
  it.each(["replace", "copy"] as const)(
    "return to a point that is back, and lose one that is not there (%s)",
    async (data) => {
      const s = await scene(`comments-${data}`);
      if (data === "copy") await open(s.session, s.workspaceId, s.x.datasetId, "Other");
      const comment = async (anchor: object) => {
        const made = await call(s.session, "POST", `/api/charts/${s.x.chartId}/annotations`, {
          anchor,
          body: "Look",
        });
        expect(made.statusCode, made.body).toBe(201);
      };
      const point = (rowId: string) => ({ kind: "point", rowId, seriesKey: s.visits });
      await comment(point(s.row(1)));
      await comment({
        kind: "category",
        columnId: s.month,
        value: "February",
        seriesKey: s.visits,
      });
      await comment(point(s.row(0)));
      const added = randomUUID();
      expect(
        await s.x.submit({
          scope: "dataset",
          kind: "insertRow",
          target: { datasetId: s.x.datasetId, rowId: added, afterRowId: null },
          value: {},
        }),
      ).toMatchObject({ ok: true });
      await comment(point(added));
      await s.x.deleteRow(s.row(1));
      const orphans = async () =>
        (
          await db.annotation.findMany({
            where: { chartId: s.x.chartId },
            orderBy: { number: "asc" },
          })
        ).map((note) => [note.number, note.orphaned]);
      expect(await orphans()).toEqual([
        [1, true],
        [2, true],
        [3, false],
        [4, false],
      ]);
      s.x.events.length = 0;
      await s.x.restore(1);
      expect(await orphans()).toEqual([
        [1, false],
        [2, false],
        [3, false],
        [4, true],
      ]);
      const { datasetId } = await chartOf(s.x.chartId);
      const kept = await db.annotation.findMany({
        where: { chartId: s.x.chartId, orphaned: false },
      });
      expect(new Set(kept.map((note) => note.datasetId))).toEqual(new Set([datasetId]));
      const told = () =>
        s.x.events.flatMap(([name, payload]) =>
          name === "annotation:updated"
            ? [(payload as { annotation: { number: number } }).annotation.number]
            : [],
        );
      await vi.waitFor(() => expect(told()).toEqual(data === "copy" ? [1, 2, 3, 4] : [1, 2, 4]));
    },
  );
});

describe("permissions", () => {
  it("lets editors restore, not viewers, and shows strangers nothing", async () => {
    const s = await scene("access");
    await s.x.retitle("Changed");
    const [editor, viewer] = [
      await member(s.workspaceId, "editor"),
      await member(s.workspaceId, "viewer"),
    ];
    const stranger = await register("stranger");
    const path = `${s.x.path}/1/restore`;
    for (const method of ["GET", "POST"] as const) {
      expect((await call(viewer.session, method, path)).statusCode).toBe(403);
      expect((await call(stranger.session, method, path)).statusCode).toBe(404);
    }
    expect(await chartOf(s.x.chartId)).toMatchObject({ title: "Changed" });
    expect((await call(editor.session, "POST", path)).statusCode).toBe(200);
    expect(await chartOf(s.x.chartId)).toMatchObject({ title: "Visits" });
  });

  it("does not let a chart override replace a shared dataset (D1)", async () => {
    const s = await scene("override");
    const y = await open(s.session, s.workspaceId, s.x.datasetId, "Other");
    const viewer = await member(s.workspaceId, "viewer");
    const editor = await member(s.workspaceId, "editor");
    await db.chartAccess.create({
      data: { chartId: s.x.chartId, userId: viewer.userId, level: "edit" },
    });
    await s.x.setCell(s.row(0), s.visits, 200);
    expect((await call(viewer.session, "POST", `${s.x.path}/1/restore`)).statusCode).toBe(200);
    expect(await datasetOf(s.x.datasetId)).toMatchObject({ revision: 2 });

    const csv = Buffer.from("Month,Visits\nMay,1\n");
    const upload = (session: string) => preview(session, s.workspaceId, "data.csv", csv);
    const replace = (session: string, { id, columns }: Awaited<ReturnType<typeof upload>>) =>
      call(session, "POST", `/api/uploads/${id}/confirm`, {
        columns: columns.map((column) => ({ type: column.type })),
        replaceDatasetId: s.x.datasetId,
        expectedDatasetRevision: 2,
      });
    // The viewer has a file ready from when they were an editor.
    const role = (value: WorkspaceRole) =>
      db.membership.updateMany({
        where: { workspaceId: s.workspaceId, userId: viewer.userId },
        data: { role: value },
      });
    await role("editor");
    const ready = await upload(viewer.session);
    await role("viewer");
    expect((await replace(viewer.session, ready)).statusCode).toBe(403);
    expect(await datasetOf(s.x.datasetId)).toMatchObject({ revision: 2 });
    // An editor may, and the chart on the dataset gets a version first.
    expect((await replace(editor.session, await upload(editor.session))).statusCode).toBe(200);
    expect((await y.versions())[0]).toMatchObject({ kind: "forced" });
  });

  it("takes no options, and knows only the chart's own versions", async () => {
    const s = await scene("options");
    await s.x.setCell(s.row(0), s.visits, 200);
    for (const body of [{ mode: "overwrite" }, { overwrite: true }]) {
      const response = await call(s.session, "POST", `${s.x.path}/1/restore`, body);
      expect(response.statusCode).toBe(400);
    }
    for (const n of ["9", "0", "x"]) {
      expect((await call(s.session, "GET", `${s.x.path}/${n}/restore`)).statusCode).toBe(404);
      expect((await call(s.session, "POST", `${s.x.path}/${n}/restore`)).statusCode).toBe(404);
    }
    expect(await s.x.versions()).toHaveLength(1);
  });
});
