import { randomUUID } from "node:crypto";
import type { OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// Dataset access needs membership of the dataset's workspace (SEC-09, V-SEC-09-1 partial;
// V-SEC-01-1 for datasets): a non-member cannot read a dataset over HTTP or reach it over the
// socket, not even through a chart of their own workspace. Share and embed tokens arrive later.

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

function get(account: Account, path: string) {
  return app.inject({ method: "GET", url: path, cookies: { [SESSION_COOKIE]: account.session } });
}

async function workspaceWithChart(owner: Account, name: string) {
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name },
    cookies: { [SESSION_COOKIE]: owner.session },
  });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  const chart = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: owner.session },
  });
  const { id, dataset } = chart.json<{ chart: { id: string; dataset: { id: string } } }>().chart;
  return { workspaceId, chartId: id, datasetId: dataset.id };
}

let ada: Account;
let bea: Account;
let a: Awaited<ReturnType<typeof workspaceWithChart>>;
let b: Awaited<ReturnType<typeof workspaceWithChart>>;

beforeAll(async () => {
  ada = await register("ada");
  bea = await register("bea");
  a = await workspaceWithChart(ada, "Workspace A");
  b = await workspaceWithChart(bea, "Workspace B");
});

describe("dataset reads", () => {
  it("answer a non-member exactly like an unknown or malformed dataset", async () => {
    expect((await get(bea, `/api/datasets/${b.datasetId}`)).statusCode).toBe(200);
    for (const path of [
      `/api/datasets/${b.datasetId}`,
      `/api/datasets/${randomUUID()}`,
      "/api/datasets/nope",
    ]) {
      const response = await get(ada, path);
      expect(response.statusCode, path).toBe(404);
      expect(response.json()).toEqual({ error: "not_found" });
    }
  });

  it("stop when the member leaves the workspace", async () => {
    const leaver = await register("leaver");
    await db.membership.create({
      data: { workspaceId: b.workspaceId, userId: leaver.id, role: "editor" },
    });
    expect((await get(leaver, `/api/datasets/${b.datasetId}`)).statusCode).toBe(200);
    await db.membership.delete({
      where: { workspaceId_userId: { workspaceId: b.workspaceId, userId: leaver.id } },
    });
    expect((await get(leaver, `/api/datasets/${b.datasetId}`)).statusCode).toBe(404);
  });
});

describe("dataset operations", () => {
  it("cannot reach another workspace's dataset, through its chart or through one's own", async () => {
    const rows = await db.datasetRow.findMany({ where: { datasetId: b.datasetId } });
    const before = { rows, operations: await db.operation.count() };
    const rowId = rows[0]?.rowId ?? "";
    const columnId = (await db.dataset.findUniqueOrThrow({ where: { id: b.datasetId } }))
      .columns as { id: string }[];

    const socket = await openSocket(url, { session: ada.session });
    opened.push(socket);
    // B's chart: not visible to Ada.
    expect(await socket.emitWithAck("chart:join", { chartId: b.chartId })).toEqual({
      ok: false,
      code: "not_found",
    });
    // Ada's own chart, naming B's dataset: refused before anything is written.
    expect(await socket.emitWithAck("chart:join", { chartId: a.chartId })).toMatchObject({
      ok: true,
    });
    const ops = [
      {
        kind: "setCell",
        target: { datasetId: b.datasetId, rowId, columnId: columnId[1]?.id },
        value: 1,
      },
      {
        kind: "insertRow",
        target: { datasetId: b.datasetId, rowId: randomUUID(), afterRowId: null },
        value: {},
      },
      { kind: "deleteRow", target: { datasetId: b.datasetId, rowId }, value: null },
    ];
    for (const op of ops) {
      for (const chartId of [a.chartId, b.chartId]) {
        const ack = (await socket.emitWithAck("op:submit", {
          opId: randomUUID(),
          chartId,
          scope: "dataset",
          baseRevision: 1,
          ...op,
        })) as OpSubmitAck;
        expect(
          ack,
          `${op.kind} via ${chartId === a.chartId ? "own" : "their"} chart`,
        ).toMatchObject({ ok: false, code: "forbidden" });
      }
    }
    expect({
      rows: await db.datasetRow.findMany({ where: { datasetId: b.datasetId } }),
      operations: await db.operation.count(),
    }).toEqual(before);
  });
});
