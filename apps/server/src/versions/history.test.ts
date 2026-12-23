import { randomUUID } from "node:crypto";
import {
  versionListResponseSchema,
  versionPreviewResponseSchema,
  versionSavedResponseSchema,
  type VersionCreatedPayload,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import type { WorkspaceRole } from "../generated/prisma/enums.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { uploadHelpers } from "../test/uploads.js";

// The history list, a version's preview, and named versions (AC-COL-03-2, AC-COL-03-4).

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const url = await listen(app);
const { register, workspace } = uploadHelpers(app, db);
const sockets: Socket[] = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});
afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

function call(session: string, method: "GET" | "POST" | "PUT", path: string, payload?: object) {
  const cookies = { [SESSION_COOKIE]: session };
  return method === "GET"
    ? app.inject({ method, url: path, cookies })
    : injectWithCsrf(app, { method, url: path, payload: payload ?? {}, cookies });
}

/** A workspace with one bar chart of the Sample data, its owner's socket, and what it hears. */
async function scene(label: string) {
  const owner = await workspace(label);
  const { workspaceId } = owner;
  const created = await call(owner.session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    title: "Visits",
  });
  const { chart } = created.json<{ chart: { id: string; dataset: { id: string } } }>();
  const dataset = await db.dataset.findUniqueOrThrow({ where: { id: chart.dataset.id } });
  const rows = await db.datasetRow.findMany({
    where: { datasetId: dataset.id },
    orderBy: { position: "asc" },
  });
  const [month, visits] = (dataset.columns as { id: string }[]).map(({ id }) => id);
  const socket = await openSocket(url, { session: owner.session });
  sockets.push(socket);
  const events: [string, unknown][] = [];
  socket.onAny((name: string, payload: unknown) => events.push([name, payload]));
  expect(await socket.emitWithAck("chart:join", { chartId: chart.id })).toMatchObject({ ok: true });
  events.length = 0;
  const submit = async (op: object) =>
    expect(
      await socket.emitWithAck("op:submit", {
        opId: randomUUID(),
        baseRevision: 0,
        chartId: chart.id,
        ...op,
      }),
    ).toMatchObject({ ok: true });
  return {
    owner,
    workspaceId,
    chartId: chart.id,
    datasetId: dataset.id,
    path: `/api/charts/${chart.id}/versions`,
    month: month ?? "",
    visits: visits ?? "",
    events,
    submit,
    retitle: (value: string) =>
      submit({ scope: "chart", kind: "setField", target: "title", value }),
    setVisits: (value: number) =>
      submit({
        scope: "dataset",
        kind: "setCell",
        target: { datasetId: dataset.id, rowId: rows[0]?.rowId, columnId: visits },
        value,
      }),
  };
}

async function member(workspaceId: string, role: WorkspaceRole) {
  const user = await register(role);
  await db.membership.create({ data: { workspaceId, userId: user.userId, role } });
  return user;
}

async function list(session: string, path: string) {
  const response = await call(session, "GET", path);
  expect(response.statusCode, response.body).toBe(200);
  return versionListResponseSchema.parse(response.json()).versions;
}

async function preview(session: string, path: string, number: number) {
  const response = await call(session, "GET", `${path}/${number}`);
  expect(response.statusCode, response.body).toBe(200);
  return versionPreviewResponseSchema.parse(response.json());
}

describe("a named version", () => {
  it("is listed first for every viewer, with who saved it, and the room is told", async () => {
    const s = await scene("named");
    const editor = await member(s.workspaceId, "editor");
    const viewer = await member(s.workspaceId, "viewer");
    await s.retitle("Spring visits");
    s.events.length = 0;
    const saved = await call(editor.session, "POST", s.path, { label: "  Before review  " });
    expect(saved.statusCode, saved.body).toBe(201);
    const { version } = versionSavedResponseSchema.parse(saved.json());
    const versions = await list(viewer.session, s.path);
    expect(versions[0]).toEqual(version);
    expect(versions).toMatchObject([
      {
        number: 2,
        kind: "named",
        label: "Before review",
        savedBy: { id: editor.userId, name: "editor tester" },
        // The owner made the change, whoever saved it.
        authors: [{ id: s.owner.userId, name: "named tester" }],
        summary: { settings: ["title"] },
      },
      { number: 1, kind: "auto", label: null, savedBy: null, summary: { start: "created" } },
    ]);
    const told: VersionCreatedPayload = {
      chartId: s.chartId,
      version: 2,
      kind: "named",
      label: "Before review",
    };
    await vi.waitFor(() => expect(s.events).toEqual([["chart:version_created", told]]));
  });

  it("is saved also when nothing changed, and never changes the chart", async () => {
    const s = await scene("unchanged");
    const before = await db.chart.findUniqueOrThrow({ where: { id: s.chartId } });
    for (const label of ["First", "Second"]) {
      expect((await call(s.owner.session, "POST", s.path, { label })).statusCode).toBe(201);
    }
    expect((await list(s.owner.session, s.path)).map(({ label }) => label)).toEqual([
      "Second",
      "First",
      null,
    ]);
    expect(await db.chart.findUniqueOrThrow({ where: { id: s.chartId } })).toEqual({
      ...before,
      versionSeq: 3,
    });
  });

  it("needs a name of 1 to 80 characters and nothing else", async () => {
    const s = await scene("invalid");
    for (const body of [
      {},
      { label: "  " },
      { label: "x".repeat(81) },
      { label: "a", kind: "auto" },
    ]) {
      const response = await call(s.owner.session, "POST", s.path, body);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: "invalid_input" });
    }
    expect(await list(s.owner.session, s.path)).toHaveLength(1);
  });

  it("gets distinct numbers when several are saved at once", async () => {
    const s = await scene("together");
    const answers = await Promise.all(
      ["a", "b", "c", "d"].map((label) => call(s.owner.session, "POST", s.path, { label })),
    );
    expect(answers.map((answer) => answer.statusCode)).toEqual([201, 201, 201, 201]);
    expect((await list(s.owner.session, s.path)).map(({ number }) => number)).toEqual([
      5, 4, 3, 2, 1,
    ]);
  });
});

describe("a preview", () => {
  it("shows the settings and exact data of the version, and tells nobody", async () => {
    const s = await scene("preview");
    const viewer = await member(s.workspaceId, "viewer");
    await s.setVisits(999);
    await s.retitle("Changed");
    s.events.length = 0;
    const first = await preview(viewer.session, s.path, 1);
    expect(first).toMatchObject({
      version: { number: 1 },
      chart: { title: "Visits", type: "bar", dataset: { id: s.datasetId, name: "Sample data" } },
      config: { encoding: { x: s.month, y: [s.visits] } },
      pipeline: [],
      output: null,
      comparison: null,
    });
    expect(first.rows?.map(({ data }) => data[s.visits])).toEqual([120, 145, 170, 155]);
    // The current chart is as it was.
    const current = await call(viewer.session, "GET", `/api/charts/${s.chartId}`);
    expect(current.json()).toMatchObject({ chart: { title: "Changed" } });
    // Anything a preview sent would arrive before this answer.
    await s.retitle("Changed again");
    expect(s.events.map(([name]) => name)).toEqual(["op:applied"]);
  });

  it("runs the steps the dataset had then, not the ones it has now", async () => {
    const s = await scene("steps");
    const save = (steps: object[], basePipelineVersion: number) =>
      call(s.owner.session, "PUT", `/api/datasets/${s.datasetId}/pipeline`, {
        steps,
        basePipelineVersion,
      });
    const sort = {
      id: randomUUID(),
      type: "sort",
      keys: [{ columnId: s.visits, direction: "desc" }],
    };
    expect((await save([sort], 0)).statusCode).toBe(200);
    await call(s.owner.session, "POST", s.path, { label: "Sorted" });
    expect((await save([], 1)).statusCode).toBe(200);
    const sorted = await preview(s.owner.session, s.path, 2);
    expect(sorted.rows).toBeNull();
    expect(sorted.pipeline).toEqual([sort]);
    expect(
      sorted.output?.ok === true ? sorted.output.rows.map(({ data }) => data[s.visits]) : null,
    ).toEqual([170, 155, 145, 120]);
  });

  it("shows a compared dataset with its current data", async () => {
    const s = await scene("compared");
    const other = await scene("elsewhere");
    const mine = await call(s.owner.session, "POST", `/api/workspaces/${s.workspaceId}/charts`, {
      type: "bar",
    });
    const compared = mine.json<{ chart: { dataset: { id: string } } }>().chart.dataset.id;
    const saveComparing = async (datasetId: string, label: string) => {
      await db.chart.update({
        where: { id: s.chartId },
        data: { config: { comparison: { datasetId } } },
      });
      await call(s.owner.session, "POST", s.path, { label });
    };
    await saveComparing(compared, "Comparing");
    await saveComparing(other.datasetId, "Foreign");
    expect((await preview(s.owner.session, s.path, 2)).comparison).toMatchObject({
      status: "ok",
      datasetId: compared,
    });
    // One in another workspace stays unreadable, whatever a version names.
    expect((await preview(s.owner.session, s.path, 3)).comparison).toEqual({
      status: "unavailable",
    });
  });
});

describe("the list", () => {
  it("comes in pages of 50, newest first", async () => {
    const s = await scene("pages");
    const first = await db.chartVersion.findFirstOrThrow({ where: { chartId: s.chartId } });
    await db.chartVersion.createMany({
      data: Array.from({ length: 59 }, (_, at) => ({
        ...first,
        id: randomUUID(),
        number: at + 2,
        config: {},
        pipeline: [],
        summary: first.summary as object,
      })),
    });
    const newest = await list(s.owner.session, s.path);
    expect([newest.length, newest[0]?.number, newest.at(-1)?.number]).toEqual([50, 60, 11]);
    const older = await list(s.owner.session, `${s.path}?before=11`);
    expect([older.length, older[0]?.number, older.at(-1)?.number]).toEqual([10, 10, 1]);
    for (const query of ["before=0", "before=x", "limit=5"]) {
      expect((await call(s.owner.session, "GET", `${s.path}?${query}`)).statusCode).toBe(400);
    }
  });
});

describe("permissions", () => {
  it("lets viewers read but not save, and hides a chart from everyone else", async () => {
    const s = await scene("access");
    const viewer = await member(s.workspaceId, "viewer");
    const stranger = await register("stranger");
    const denied = await call(viewer.session, "POST", s.path, { label: "Mine" });
    expect(denied.statusCode).toBe(403);
    for (const [method, path] of [
      ["GET", s.path],
      ["GET", `${s.path}/1`],
      ["POST", s.path],
    ] as const) {
      const response = await call(stranger.session, method, path, { label: "Mine" });
      expect(response.statusCode, `${method} ${path}`).toBe(404);
    }
    // A member whose access to this chart was taken away, too.
    await db.chart.update({ where: { id: s.chartId }, data: { restricted: true } });
    expect((await call(viewer.session, "GET", s.path)).statusCode).toBe(404);
    expect((await call(viewer.session, "GET", `${s.path}/1`)).statusCode).toBe(404);
    expect(await list(s.owner.session, s.path)).toHaveLength(1);
  });

  it("answers 404 for a version the chart does not have", async () => {
    const s = await scene("missing");
    for (const n of ["2", "0", "x", "99999999999"]) {
      expect((await call(s.owner.session, "GET", `${s.path}/${n}`)).statusCode).toBe(404);
    }
  });
});
