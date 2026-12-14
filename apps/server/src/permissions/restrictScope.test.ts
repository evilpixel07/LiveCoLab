import { randomUUID } from "node:crypto";
import type { OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// Restriction scope (D9, V-AUTH-05-4 server part): restricting chart X hides X, its settings,
// and its access from members without an override, but not the dataset X uses, which any member
// still reads, and edits through another chart they may edit.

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

function call(account: Account, method: "GET" | "POST" | "PUT", path: string, payload?: object) {
  return injectWithCsrf(app, {
    method,
    url: path,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

interface DatasetRead {
  dataset: { id: string; name: string; columns: { id: string; name: string }[] };
}

interface RowsRead {
  rows: { id: string; data: Record<string, unknown> }[];
}

/**
 * Admin, Eve (editor), Val (viewer), and an outsider; chart X (restricted, no overrides) and
 * chart Y on the same dataset D.
 */
async function restrictedChartOnSharedData() {
  const admin = await register("admin");
  const eve = await register("eve");
  const val = await register("val");
  const outsider = await register("outsider");
  const created = await call(admin, "POST", "/api/workspaces", { name: "Scope team" });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: eve.id, role: "editor" },
      { workspaceId, userId: val.id, role: "viewer" },
    ],
  });
  const charts = `/api/workspaces/${workspaceId}/charts`;
  const x = (await call(admin, "POST", charts, { type: "bar", title: "X" })).json<{
    chart: { id: string; dataset: { id: string } };
  }>().chart;
  const datasetId = x.dataset.id;
  const y = (await call(admin, "POST", charts, { type: "line", title: "Y", datasetId })).json<{
    chart: { id: string };
  }>().chart;
  const restrict = await call(admin, "PUT", `/api/charts/${x.id}/access`, {
    restricted: true,
    overrides: [],
  });
  expect(restrict.statusCode).toBe(200);
  return { admin, eve, val, outsider, workspaceId, xId: x.id, yId: y.id, datasetId };
}

async function joinChart(account: Account, chartId: string) {
  const socket = await openSocket(url, { session: account.session });
  opened.push(socket);
  return { socket, ack: await socket.emitWithAck("chart:join", { chartId }) };
}

describe("restricting a chart", () => {
  it("hides the chart, its settings, and its access from members without an override", async () => {
    const { eve, val, workspaceId, xId, yId } = await restrictedChartOnSharedData();
    for (const member of [eve, val]) {
      expect((await call(member, "GET", `/api/charts/${xId}`)).statusCode).toBe(404);
      expect((await call(member, "GET", `/api/charts/${xId}/access`)).statusCode).toBe(404);
      expect((await joinChart(member, xId)).ack).toEqual({ ok: false, code: "not_found" });
      const list = await call(member, "GET", `/api/workspaces/${workspaceId}/charts`);
      const ids = list.json<{ charts: { id: string }[] }>().charts.map((chart) => chart.id);
      expect(ids).toEqual([yId]);
    }
  });

  it("leaves its dataset readable by every member, and editable through a chart they may edit", async () => {
    const { admin, eve, val, outsider, xId, yId, datasetId } = await restrictedChartOnSharedData();
    const asAdmin = await call(admin, "GET", `/api/datasets/${datasetId}`);
    expect(asAdmin.statusCode).toBe(200);
    const rowsAsAdmin = await call(admin, "GET", `/api/datasets/${datasetId}/rows`);
    for (const member of [eve, val]) {
      const read = await call(member, "GET", `/api/datasets/${datasetId}`);
      expect(read.statusCode).toBe(200);
      expect(read.json()).toEqual(asAdmin.json());
      const rowsRead = await call(member, "GET", `/api/datasets/${datasetId}/rows`);
      expect(rowsRead.statusCode).toBe(200);
      expect(rowsRead.json()).toEqual(rowsAsAdmin.json());
    }
    const { dataset } = asAdmin.json<DatasetRead>();
    const { rows } = rowsAsAdmin.json<RowsRead>();
    expect(dataset).toMatchObject({ id: datasetId, name: "Sample data", readOnly: false });
    expect(rows).toHaveLength(4);

    // Eve edits D through Y, which is not restricted; X stays closed to her.
    const visits = dataset.columns.find((column) => column.name === "Visits")?.id ?? "";
    const { socket, ack } = await joinChart(eve, yId);
    expect(ack).toEqual({ ok: true, chartId: yId, level: "edit" });
    const edited = (await socket.emitWithAck("op:submit", {
      opId: randomUUID(),
      chartId: yId,
      scope: "dataset",
      baseRevision: 1,
      kind: "setCell",
      target: { datasetId, rowId: rows[0]?.id, columnId: visits },
      value: 999,
    })) as OpSubmitAck;
    expect(edited.ok).toBe(true);
    const after = (await call(val, "GET", `/api/datasets/${datasetId}/rows`)).json<RowsRead>();
    expect(after.rows[0]?.data[visits]).toBe(999);
    expect((await joinChart(eve, xId)).ack).toEqual({ ok: false, code: "not_found" });

    // Outside the workspace the dataset does not exist.
    expect((await call(outsider, "GET", `/api/datasets/${datasetId}`)).statusCode).toBe(404);
    expect((await call(outsider, "GET", `/api/datasets/${datasetId}/rows`)).statusCode).toBe(404);
  });

  it("answers 404 for unknown and malformed dataset IDs and 401 without a session", async () => {
    const { admin, datasetId } = await restrictedChartOnSharedData();
    for (const id of [randomUUID(), "not-a-uuid"]) {
      expect((await call(admin, "GET", `/api/datasets/${id}`)).statusCode).toBe(404);
    }
    const anonymous = await app.inject({ method: "GET", url: `/api/datasets/${datasetId}` });
    expect(anonymous.statusCode).toBe(401);
  });
});
