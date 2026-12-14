import { randomUUID } from "node:crypto";
import type { OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { readDatasetSnapshot, writeDatasetSnapshot } from "./snapshots.js";

// The dataset model (ARCHITECTURE.md section 8, V-DEP-01-1 partial): snapshots round trip,
// rows are read in pages, every change advances the revision and keeps the row count, and
// datasets stay inside their workspace.

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const url = await listen(app);
const opened: Socket[] = [];

afterEach(() => {
  for (const socket of opened.splice(0)) socket.close();
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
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
  return cookieValue(response, SESSION_COOKIE);
}

async function call(session: string, method: "GET" | "POST", path: string, payload?: object) {
  return injectWithCsrf(app, {
    method,
    url: path,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: session },
  });
}

/** A user's own workspace with one bar chart on new Sample data. */
async function workspaceWithChart(label: string) {
  const session = await register(label);
  const created = await call(session, "POST", "/api/workspaces", { name: `${label} data` });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  const chart = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
  });
  const { id: chartId, dataset } = chart.json<{
    chart: { id: string; dataset: { id: string } };
  }>().chart;
  return { session, workspaceId, chartId, datasetId: dataset.id };
}

interface DatasetMeta {
  dataset: {
    id: string;
    name: string;
    sourceType: string;
    revision: number;
    rowCount: number;
    readOnly: boolean;
    columns: { id: string; name: string; type: string }[];
    updatedAt: string;
  };
}

interface RowsPage {
  revision: number;
  rows: { id: string; data: Record<string, unknown> }[];
  nextCursor: string | null;
}

async function meta(session: string, datasetId: string) {
  return (await call(session, "GET", `/api/datasets/${datasetId}`)).json<DatasetMeta>().dataset;
}

/** A dataset of `count` rows written directly, as an import will; positions sort in row order. */
async function bigDataset(workspaceId: string, count: number) {
  const name = randomUUID();
  const value = randomUUID();
  const dataset = await db.dataset.create({
    data: {
      workspaceId,
      name: "Bulk upload",
      sourceType: "upload",
      columns: [
        { id: name, name: "Name", type: "string" },
        { id: value, name: "Value", type: "number" },
      ],
      rowCount: count,
    },
    select: { id: true },
  });
  const rows = Array.from({ length: count }, (_, i) => ({
    datasetId: dataset.id,
    rowId: randomUUID(),
    position: `p${String(i).padStart(6, "0")}`,
    data: { [name]: `Row ${i} ${"x".repeat(20)}`, [value]: i * 1.5 },
  }));
  await db.datasetRow.createMany({ data: rows });
  return { datasetId: dataset.id, rows };
}

describe("dataset snapshots", () => {
  it("snapshots a new chart's Sample data at revision 1", async () => {
    const { session, datasetId } = await workspaceWithChart("snap");
    const dataset = await meta(session, datasetId);
    expect(dataset).toMatchObject({ sourceType: "sample", revision: 1, rowCount: 4 });

    const snapshot = await readDatasetSnapshot(db, datasetId, 1);
    expect(snapshot).toMatchObject({ datasetId, revision: 1, reason: "created" });
    expect(snapshot?.columns).toEqual(dataset.columns);
    const page = (await call(session, "GET", `/api/datasets/${datasetId}/rows`)).json<RowsPage>();
    expect(snapshot?.rows.map(({ id, data }) => ({ id, data }))).toEqual(page.rows);
    expect(await readDatasetSnapshot(db, datasetId, 2)).toBeNull();
  });

  it("round-trips 5,000 rows compressed, once per revision", async () => {
    const { workspaceId } = await workspaceWithChart("bulk");
    const { datasetId, rows } = await bigDataset(workspaceId, 5000);

    const first = await db.$transaction((tx) => writeDatasetSnapshot(tx, datasetId, "import"));
    expect(first).toEqual({ revision: 1, written: true });
    const again = await db.$transaction((tx) => writeDatasetSnapshot(tx, datasetId, "checkpoint"));
    expect(again).toEqual({ revision: 1, written: false });

    const snapshot = await readDatasetSnapshot(db, datasetId, 1);
    expect(snapshot?.reason).toBe("import");
    expect(snapshot?.rows).toEqual(
      rows.map((row) => ({ id: row.rowId, position: row.position, data: row.data })),
    );
    const stored = await db.datasetSnapshot.findUniqueOrThrow({
      where: { datasetId_revision: { datasetId, revision: 1 } },
      select: { rows: true, rowCount: true },
    });
    expect(stored.rowCount).toBe(5000);
    const raw = Buffer.byteLength(JSON.stringify(snapshot?.rows));
    expect(stored.rows.byteLength).toBeLessThan(raw / 4);
  });
});

describe("dataset rows in pages", () => {
  it("returns every row once, in order, across pages", async () => {
    const { session, workspaceId } = await workspaceWithChart("pages");
    const { datasetId, rows } = await bigDataset(workspaceId, 25);
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? "limit=10" : `limit=10&revision=1&cursor=${cursor}`;
      const response = await call(session, "GET", `/api/datasets/${datasetId}/rows?${query}`);
      expect(response.statusCode).toBe(200);
      const page = response.json<RowsPage>();
      expect(page.revision).toBe(1);
      sizes.push(page.rows.length);
      seen.push(...page.rows.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(sizes).toEqual([10, 10, 5]);
    expect(seen).toEqual(rows.map((row) => row.rowId));

    // The default page is 200 rows.
    const all = (await call(session, "GET", `/api/datasets/${datasetId}/rows`)).json<RowsPage>();
    expect(all.rows).toHaveLength(25);
    expect(all.nextCursor).toBeNull();
  });

  it("refuses to continue across a revision change, and rejects bad page requests", async () => {
    const { session, workspaceId } = await workspaceWithChart("changed");
    const { datasetId } = await bigDataset(workspaceId, 5);
    const first = (
      await call(session, "GET", `/api/datasets/${datasetId}/rows?limit=2`)
    ).json<RowsPage>();
    await db.$executeRaw`UPDATE datasets SET revision = revision + 1 WHERE id = ${datasetId}::uuid`;
    const next = await call(
      session,
      "GET",
      `/api/datasets/${datasetId}/rows?limit=2&revision=1&cursor=${first.nextCursor ?? ""}`,
    );
    expect(next.statusCode).toBe(409);
    expect(next.json()).toMatchObject({ error: "revision_changed", revision: 2 });

    for (const query of ["limit=0", "limit=1001", "limit=ten", "cursor=nope", "sort=desc"]) {
      const response = await call(session, "GET", `/api/datasets/${datasetId}/rows?${query}`);
      expect(response.statusCode, query).toBe(400);
    }
  });
});

describe("dataset revisions", () => {
  it("advances the revision on every row change and keeps the row count", async () => {
    const { session, chartId, datasetId } = await workspaceWithChart("revisions");
    const before = await meta(session, datasetId);
    const visits = before.columns.find((column) => column.name === "Visits")?.id ?? "";
    const firstRow = (
      await call(session, "GET", `/api/datasets/${datasetId}/rows`)
    ).json<RowsPage>().rows[0]?.id;
    const socket = await openSocket(url, { session });
    opened.push(socket);
    expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
    const submit = (kind: string, target: object, value: unknown) =>
      socket.emitWithAck("op:submit", {
        opId: randomUUID(),
        chartId,
        scope: "dataset",
        baseRevision: 1,
        kind,
        target: { datasetId, ...target },
        value,
      }) as Promise<OpSubmitAck>;

    const newRow = randomUUID();
    expect(await submit("insertRow", { rowId: newRow, afterRowId: null }, {})).toMatchObject({
      ok: true,
      revision: 2,
    });
    expect(await meta(session, datasetId)).toMatchObject({ revision: 2, rowCount: 5 });
    expect(await submit("setCell", { rowId: newRow, columnId: visits }, 10)).toMatchObject({
      ok: true,
      revision: 3,
    });
    expect(await meta(session, datasetId)).toMatchObject({ revision: 3, rowCount: 5 });
    expect(await submit("deleteRow", { rowId: firstRow }, null)).toMatchObject({
      ok: true,
      revision: 4,
    });
    expect(await meta(session, datasetId)).toMatchObject({ revision: 4, rowCount: 4 });
    // A refused change leaves both alone.
    expect(await submit("deleteRow", { rowId: firstRow }, null)).toMatchObject({
      ok: false,
      code: "target_missing",
    });
    expect(await meta(session, datasetId)).toMatchObject({ revision: 4, rowCount: 4 });
    expect(await db.datasetRow.count({ where: { datasetId } })).toBe(4);
  });
});

describe("workspace isolation", () => {
  it("lists a workspace's datasets to its members only", async () => {
    const a = await workspaceWithChart("ada");
    const b = await workspaceWithChart("bea");
    const { datasetId: bulkId } = await bigDataset(a.workspaceId, 3);
    // The bulk dataset was created last, so it comes first.
    await db.$executeRaw`UPDATE datasets SET updated_at = now() + interval '1 second' WHERE id = ${bulkId}::uuid`;

    const list = await call(a.session, "GET", `/api/workspaces/${a.workspaceId}/datasets`);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({
      datasets: [
        expect.objectContaining({
          id: bulkId,
          name: "Bulk upload",
          sourceType: "upload",
          revision: 1,
          rowCount: 3,
          columnCount: 2,
          readOnly: false,
          chartCount: 0,
        }),
        expect.objectContaining({
          id: a.datasetId,
          name: "Sample data",
          sourceType: "sample",
          rowCount: 4,
          chartCount: 1,
        }),
      ],
    });
    const ownB = await call(b.session, "GET", `/api/workspaces/${b.workspaceId}/datasets`);
    expect(ownB.json<{ datasets: { id: string }[] }>().datasets.map((d) => d.id)).toEqual([
      b.datasetId,
    ]);

    for (const path of [
      `/api/workspaces/${a.workspaceId}/datasets`,
      `/api/datasets/${a.datasetId}`,
      `/api/datasets/${a.datasetId}/rows`,
    ]) {
      const response = await call(b.session, "GET", path);
      expect(response.statusCode, path).toBe(404);
    }
  });
});
