import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  apiRefreshFailedSchema,
  applyPipeline,
  apiSourceCreatedSchema,
  apiSourceRefreshedSchema,
  chartReplayPayloadSchema,
  chartSnapshotPayloadSchema,
  datasetDuplicatedSchema,
  datasetResponseSchema,
  type DatasetCheckedPayload,
  type DatasetRefreshFailedPayload,
  type DatasetUpdatedPayload,
  type PipelineStep,
  type TableRow,
  type VersionCreatedPayload,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import type { DatasetReplace } from "../datasets/replaceHook.js";
import { readDatasetSnapshot } from "../datasets/snapshots.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { uploadHelpers } from "../test/uploads.js";
import { forceVersions } from "../versions/model.js";
import { frankfurterProvider } from "./frankfurter.js";

// Refreshing an API dataset (V-DATA-07-1 to V-DATA-07-4 server part): the Frankfurter connector
// on a local mock whose rates change between requests. Success replaces the data as a new
// revision and tells every chart; any failure keeps the data and says why; a source is fetched at
// most once per 30 seconds; and Refresh skips the 6-hour cache. Also "Duplicate as editable".

interface Rate {
  date: string;
  base: string;
  quote: string;
  rate: number;
}

/** Rates the mock knows, by date; a test publishes another day by adding to it. */
let published: Record<string, Record<string, number>> = {};
type Mode = "ok" | "timeout" | "error" | "big" | "malformed" | "empty";
let mode: Mode = "ok";
let requests = 0;
/** Runs while a request is being answered, such as a role change during the fetch. */
let duringFetch: (() => Promise<void>) | null = null;
/** Runs inside the transaction that replaces the data. */
let duringReplace: (() => Promise<void>) | null = null;
const hanging: ServerResponse[] = [];

const mock = createServer((req, res) => {
  requests += 1;
  const url = new URL(req.url ?? "/", "http://mock");
  const quotes = (url.searchParams.get("quotes") ?? "").split(",");
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const answer = () => {
    switch (mode) {
      case "timeout":
        hanging.push(res);
        return;
      case "error":
        return json(500, { message: "down" });
      case "big":
        return json(200, "x".repeat(20_000));
      case "malformed":
        return json(200, { rates: {} });
      case "empty":
        return json(200, []);
      case "ok": {
        const rates: Rate[] = Object.entries(published).flatMap(([date, byQuote]) =>
          Object.entries(byQuote)
            .filter(([quote]) => quotes.includes(quote))
            .map(([quote, rate]) => ({ date, base: "EUR", quote, rate })),
        );
        return json(200, rates);
      }
    }
  };
  void (duringFetch?.() ?? Promise.resolve()).then(answer);
});
await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));

const db = createDb(process.env.DATABASE_URL ?? "");
const hookCalls: { change: DatasetReplace; revision: number }[] = [];
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  apiProviders: {
    frankfurter: frankfurterProvider({
      origin: `http://127.0.0.1:${(mock.address() as AddressInfo).port}`,
      today: () => "2026-12-17",
    }),
  },
  apiFetchLimits: { timeoutMs: 2000, maxBytes: 10_000, maxRedirects: 3 },
  apiSourceCreateLimit: { burst: 1000, perSecond: 1000 },
  beforeDatasetReplace: async (tx, change) => {
    const { revision } = await tx.dataset.findUniqueOrThrow({
      where: { id: change.datasetId },
      select: { revision: true },
    });
    hookCalls.push({ change, revision });
    await duringReplace?.();
    return forceVersions(tx, change);
  },
});
const url = await listen(app);
const { register, workspace } = uploadHelpers(app, db);
const sockets: Socket[] = [];

afterAll(async () => {
  for (const socket of sockets) socket.close();
  for (const res of hanging) res.destroy();
  await app.close();
  await db.$disconnect();
  await new Promise((resolve) => mock.close(resolve));
});

beforeEach(async () => {
  published = {
    "2026-12-15": { USD: 1.075, GBP: 0.83 },
    "2026-12-16": { USD: 1.0738, GBP: 0.831 },
  };
  mode = "ok";
  requests = 0;
  duringFetch = null;
  duringReplace = null;
  hookCalls.length = 0;
  await db.apiCache.deleteMany({ where: { provider: "frankfurter" } });
});

/** Ends in the future, so later days can still arrive (D47). */
const PARAMS = {
  base: "EUR",
  quotes: ["USD", "GBP"],
  from: "2026-12-15",
  to: "2027-01-31",
  shape: "wide",
};

function call(
  session: string | null,
  method: "GET" | "POST" | "PUT",
  path: string,
  payload?: object,
) {
  return injectWithCsrf(app, {
    method,
    url: path,
    ...(payload === undefined ? {} : { payload }),
    ...(session === null ? {} : { cookies: { [SESSION_COOKIE]: session } }),
  });
}

const refresh = (session: string | null, datasetId: string) =>
  call(session, "POST", `/api/api-sources/${datasetId}/refresh`);

async function createSource(session: string, workspaceId: string, params: object = PARAMS) {
  const response = await call(session, "POST", `/api/workspaces/${workspaceId}/api-sources`, {
    provider: "frankfurter",
    params,
  });
  expect(response.statusCode, response.body).toBe(201);
  return apiSourceCreatedSchema.parse(response.json());
}

/** Moves the source's last fetch 31 s back, as if the 30 s had passed. */
async function waitOut(datasetId: string) {
  await db.apiSource.update({
    where: { datasetId },
    data: { lastAttemptAt: new Date(Date.now() - 31_000) },
  });
}

async function member(workspaceId: string, role: "viewer" | "editor") {
  const user = await register(role);
  await db.membership.create({ data: { workspaceId, userId: user.userId, role } });
  return user;
}

async function readDataset(session: string, datasetId: string) {
  const response = await call(session, "GET", `/api/datasets/${datasetId}`);
  return datasetResponseSchema.parse(response.json()).dataset;
}

async function rowsOf(datasetId: string) {
  return db.datasetRow.findMany({
    where: { datasetId },
    orderBy: { position: "asc" },
    select: { rowId: true, data: true },
  });
}

/** A source ready to refresh, a chart on it, and a viewer watching the chart. */
async function scene() {
  const owner = await workspace("refresh");
  const { dataset, source } = await createSource(owner.session, owner.workspaceId);
  const chart = await call(owner.session, "POST", `/api/workspaces/${owner.workspaceId}/charts`, {
    type: "line",
    datasetId: dataset.id,
  });
  expect(chart.statusCode).toBe(201);
  const chartId = chart.json<{ chart: { id: string } }>().chart.id;
  const viewer = await member(owner.workspaceId, "viewer");
  const socket = await openSocket(url, { session: viewer.session });
  sockets.push(socket);
  const updates: DatasetUpdatedPayload[] = [];
  const failures: DatasetRefreshFailedPayload[] = [];
  const checks: DatasetCheckedPayload[] = [];
  socket.on("dataset:checked", (payload: DatasetCheckedPayload) => checks.push(payload));
  socket.on("dataset:updated", (payload: DatasetUpdatedPayload) => updates.push(payload));
  socket.on("dataset:refresh_failed", (payload: DatasetRefreshFailedPayload) =>
    failures.push(payload),
  );
  expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  await waitOut(dataset.id);
  requests = 0;
  return { owner, viewer, dataset, source, chartId, socket, updates, failures, checks };
}

describe("a refresh that succeeds", () => {
  it("picks up new days despite the 6-hour cache and tells every chart", async () => {
    const s = await scene();
    const before = await rowsOf(s.dataset.id);
    // A cached answer exists: the same source made again is served from it, without the new day.
    published["2026-12-17"] = { USD: 1.07, GBP: 0.832 };
    const cached = await createSource(s.owner.session, s.owner.workspaceId);
    expect(cached.source).toMatchObject({ fromCache: true, latestDate: "2026-12-16" });
    expect(requests).toBe(0);

    const response = await refresh(s.owner.session, s.dataset.id);
    expect(response.statusCode, response.body).toBe(200);
    const refreshed = apiSourceRefreshedSchema.parse(response.json());
    expect(requests).toBe(1);
    expect(refreshed.dataset).toEqual({ id: s.dataset.id, revision: 2, rowCount: 3 });
    expect(refreshed.changed).toBe(true);
    expect(refreshed.source).toMatchObject({ latestDate: "2026-12-17", lastError: null });
    expect(Date.parse(refreshed.source.lastSuccessAt ?? "")).toBeGreaterThan(
      Date.parse(s.source.lastSuccessAt ?? ""),
    );

    // The checkpoint hook ran first, while the charts still showed revision 1.
    expect(hookCalls).toEqual([
      {
        change: { datasetId: s.dataset.id, chartIds: [s.chartId], reason: "refresh" },
        revision: 1,
      },
    ]);
    await vi.waitFor(() =>
      expect(s.updates).toEqual([
        { datasetId: s.dataset.id, datasetRevision: 2, reason: "refresh" },
      ]),
    );
    expect(s.failures).toEqual([]);

    // Columns and the days already there keep their IDs; the new day is added after them.
    const dataset = await readDataset(s.viewer.session, s.dataset.id);
    expect(dataset.columns).toEqual(s.dataset.columns);
    expect(dataset.source).toEqual(refreshed.source);
    const after = await rowsOf(s.dataset.id);
    expect(after.slice(0, 2)).toEqual(before);
    expect(Object.values(after[2]?.data as object)).toEqual(
      expect.arrayContaining(["2026-12-17", 1.07, 0.832]),
    );
    const snapshot = await readDatasetSnapshot(db, s.dataset.id, 2);
    expect(snapshot).toMatchObject({ reason: "refresh" });
    expect(snapshot?.rows).toHaveLength(3);

    // The new answer replaced the cached one, so the next source made has the new day too.
    const next = await createSource(s.owner.session, s.owner.workspaceId);
    expect(next.source).toMatchObject({ fromCache: true, latestDate: "2026-12-17" });
    expect(requests).toBe(1);
  });

  it("saves a version of what each chart showed before new data replaces it", async () => {
    const s = await scene();
    const versions: VersionCreatedPayload[] = [];
    s.socket.on("chart:version_created", (version: VersionCreatedPayload) =>
      versions.push(version),
    );
    published["2026-12-17"] = { USD: 1.07, GBP: 0.832 };
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(200);
    // Nothing had changed since the chart was created, which its first version recorded.
    expect(await db.chartVersion.count({ where: { chartId: s.chartId } })).toBe(1);
    await waitOut(s.dataset.id);
    published["2026-12-18"] = { USD: 1.08, GBP: 0.833 };
    delete published["2026-12-17"];
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(200);
    const forced = await db.chartVersion.findMany({
      where: { chartId: s.chartId, number: { gt: 1 } },
      include: { snapshot: { select: { rowCount: true, reason: true } } },
    });
    expect(forced).toMatchObject([
      {
        number: 2,
        kind: "forced",
        datasetRevision: 2,
        authorIds: [s.owner.userId],
        summary: { data: "refresh", settings: [] },
        snapshot: { rowCount: 3, reason: "refresh" },
      },
    ]);
    await vi.waitFor(() =>
      expect(versions).toEqual([{ chartId: s.chartId, version: 2, kind: "forced", label: null }]),
    );
  });

  it("tells charts that compare with the dataset, only when its data changed", async () => {
    const s = await scene();
    const created = await call(
      s.owner.session,
      "POST",
      `/api/workspaces/${s.owner.workspaceId}/charts`,
      { type: "line" },
    );
    const chartId = created.json<{ chart: { id: string } }>().chart.id;
    await db.chart.update({
      where: { id: chartId },
      data: { config: { comparison: { datasetId: s.dataset.id } } },
    });
    const socket = await openSocket(url, { session: s.viewer.session });
    sockets.push(socket);
    const events: unknown[][] = [];
    socket.onAny((...event: unknown[]) => events.push(event));
    expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
    events.length = 0;

    const same = await refresh(s.owner.session, s.dataset.id);
    expect(apiSourceRefreshedSchema.parse(same.json()).changed).toBe(false);
    await waitOut(s.dataset.id);
    published["2026-12-17"] = { USD: 1.07, GBP: 0.832 };
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(200);
    await vi.waitFor(() =>
      expect(events).toEqual([
        ["comparison:updated", { datasetId: s.dataset.id, datasetRevision: 2 }],
      ]),
    );
  });

  it("names a currency that has no rates any more, keeping the others", async () => {
    const s = await scene();
    published = { "2026-12-15": { USD: 1.075 }, "2026-12-16": { USD: 1.0738 } };
    const response = await refresh(s.owner.session, s.dataset.id);
    const { source, dataset } = apiSourceRefreshedSchema.parse(response.json());
    expect(source.missing).toEqual(["GBP"]);
    expect(dataset.rowCount).toBe(2);
  });

  it("updates only the status when the data is the same, and clears a failure", async () => {
    const s = await scene();
    const read = () =>
      db.dataset.findUniqueOrThrow({
        where: { id: s.dataset.id },
        select: { revision: true, updatedAt: true, columns: true, rowCount: true },
      });
    const [before, rows] = [await read(), await rowsOf(s.dataset.id)];
    mode = "error";
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(502);
    mode = "ok";
    await waitOut(s.dataset.id);

    const response = await refresh(s.owner.session, s.dataset.id);
    expect(response.statusCode, response.body).toBe(200);
    const answer = apiSourceRefreshedSchema.parse(response.json());
    expect(answer).toMatchObject({
      changed: false,
      dataset: { revision: 1, rowCount: 2 },
      source: { lastError: null, latestDate: "2026-12-16" },
    });
    expect(Date.parse(answer.source.lastSuccessAt ?? "")).toBeGreaterThan(
      Date.parse(s.source.lastSuccessAt ?? ""),
    );
    expect(await read()).toEqual(before);
    expect(await rowsOf(s.dataset.id)).toEqual(rows);
    expect(await readDatasetSnapshot(db, s.dataset.id, 2)).toBeNull();
    expect(hookCalls).toEqual([]);
    await vi.waitFor(() =>
      expect(s.checks).toEqual([{ datasetId: s.dataset.id, source: answer.source }]),
    );
    expect(s.updates).toEqual([]);

    // A corrected rate is a change, even with the same dates.
    published["2026-12-16"] = { USD: 1.08, GBP: 0.831 };
    await waitOut(s.dataset.id);
    const corrected = await refresh(s.owner.session, s.dataset.id);
    expect(corrected.json()).toMatchObject({ changed: true, dataset: { revision: 2 } });
    expect((await rowsOf(s.dataset.id)).map((row) => row.rowId)).toEqual(
      rows.map((row) => row.rowId),
    );
  });
});

describe("a refresh that fails", () => {
  it.each([
    ["timeout", 502, "timeout", "The provider did not answer within 2 seconds."],
    ["error", 502, "http_error", "The provider answered with an error (HTTP 500)."],
    ["big", 502, "too_large", /larger than/],
    ["malformed", 502, "invalid_response", /not in the expected format/],
    ["empty", 422, "no_rates", "The provider has no rates for these currencies and dates."],
  ] as const)("keeps the data and says why: %s", async (failing, status, code, message) => {
    const s = await scene();
    const before = await rowsOf(s.dataset.id);
    const matcher = typeof message === "string" ? message : expect.stringMatching(message);
    mode = failing;
    const response = await refresh(s.owner.session, s.dataset.id);
    expect(response.statusCode, response.body).toBe(status);
    const failed = apiRefreshFailedSchema.parse(response.json());
    expect(failed).toMatchObject({
      error: code === "no_rates" ? "no_rates" : "provider_failed",
      code,
      message: matcher,
      source: { lastError: matcher, lastSuccessAt: s.source.lastSuccessAt },
    });

    // The charts are told, with the time of the data they still show.
    await vi.waitFor(() =>
      expect(s.failures).toEqual([
        { datasetId: s.dataset.id, error: matcher, lastSuccessAt: s.source.lastSuccessAt },
      ]),
    );
    expect(s.updates).toEqual([]);
    expect(hookCalls).toEqual([]);
    const dataset = await readDataset(s.viewer.session, s.dataset.id);
    expect(dataset).toMatchObject({ revision: 1, rowCount: 2, source: failed.source });
    expect(await rowsOf(s.dataset.id)).toEqual(before);

    // The attempt time is stored, and the next success clears the error.
    const stored = await db.apiSource.findUniqueOrThrow({ where: { datasetId: s.dataset.id } });
    expect(Date.now() - (stored.lastAttemptAt?.getTime() ?? 0)).toBeLessThan(10_000);
    mode = "ok";
    await waitOut(s.dataset.id);
    const retried = await refresh(s.owner.session, s.dataset.id);
    expect(apiSourceRefreshedSchema.parse(retried.json()).source.lastError).toBeNull();
  });

  it("is told to people who open or rejoin the chart later", async () => {
    const s = await scene();
    mode = "error";
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(502);
    const opened = await call(s.viewer.session, "GET", `/api/charts/${s.chartId}`);
    const snapshot = chartSnapshotPayloadSchema.parse({
      chartId: s.chartId,
      ...opened.json<object>(),
    });
    expect(snapshot.chart.dataset.source?.lastError).toMatch(/HTTP 500/);

    // A rejoin with nothing missed gets a replay, which carries the failure as well.
    const replayed = new Promise<unknown>((resolve) => s.socket.once("chart:replay", resolve));
    await s.socket.emitWithAck("chart:join", {
      chartId: s.chartId,
      sinceRevision: snapshot.revision,
      sinceDatasetRevision: snapshot.datasetRevision,
    });
    const replay = chartReplayPayloadSchema.parse(await replayed);
    expect(replay.source).toEqual(snapshot.chart.dataset.source);
  });
});

describe("limits and permissions", () => {
  it("fetches a source at most once per 30 seconds, whoever asks", async () => {
    const s = await scene();
    const editor = await member(s.owner.workspaceId, "editor");
    const answers = await Promise.all([
      refresh(s.owner.session, s.dataset.id),
      refresh(editor.session, s.dataset.id),
    ]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 429]);
    const limited = answers.find((answer) => answer.statusCode === 429);
    expect(limited?.json()).toMatchObject({
      error: "rate_limited",
      message: expect.stringMatching(/Try again in \d+ seconds\./),
    });
    expect(Number(limited?.headers["retry-after"])).toBeGreaterThan(25);
    expect(requests).toBe(1);

    // A failed attempt counts as well.
    await waitOut(s.dataset.id);
    mode = "error";
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(502);
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(429);
    expect(requests).toBe(2);
  });

  it("refuses a second refresh while one still runs, even after the 30 seconds", async () => {
    const s = await scene();
    const second: { status: number; error: string }[] = [];
    const tryAgain = async () => {
      await waitOut(s.dataset.id);
      const answer = await refresh(s.owner.session, s.dataset.id);
      second.push({ status: answer.statusCode, error: answer.json<{ error: string }>().error });
    };
    published["2026-12-17"] = { USD: 1.07, GBP: 0.832 };
    // While the provider answers, and again while the new data is being written.
    duringFetch = tryAgain;
    duringReplace = tryAgain;
    const first = await refresh(s.owner.session, s.dataset.id);
    expect(first.statusCode, first.body).toBe(200);
    const busy = { status: 409, error: "refresh_in_progress" };
    expect(second).toEqual([busy, busy]);
    expect(requests).toBe(1);

    // It ended, so the next one may run.
    duringFetch = duringReplace = null;
    await waitOut(s.dataset.id);
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(200);
  });

  it.each(["older data", "a failure"])(
    "drops %s from a refresh that another one took over from",
    async (late) => {
      const s = await scene();
      const old = published;
      let newer: ReturnType<typeof apiSourceRefreshedSchema.parse> | undefined;
      duringFetch = async () => {
        duringFetch = null;
        // As if the first refresh's server had stopped: its claim lapses and a new one runs.
        await db.apiSource.update({
          where: { datasetId: s.dataset.id },
          data: { refreshExpiresAt: new Date(Date.now() - 1000) },
        });
        await waitOut(s.dataset.id);
        published = { ...old, "2026-12-17": { USD: 1.07, GBP: 0.832 } };
        const response = await refresh(s.owner.session, s.dataset.id);
        newer = apiSourceRefreshedSchema.parse(response.json());
        // The first one's answer, sent now, is from before the new day.
        published = old;
        if (late === "a failure") mode = "error";
      };
      const first = await refresh(s.owner.session, s.dataset.id);
      expect(first.statusCode, first.body).toBe(409);
      expect(first.json()).toMatchObject({ error: "refresh_superseded" });
      expect(requests).toBe(2);

      const dataset = await readDataset(s.owner.session, s.dataset.id);
      expect(dataset).toMatchObject({ revision: 2, rowCount: 3 });
      expect(dataset.source).toEqual(newer?.source);
      expect(s.failures).toEqual([]);
      // The shared cache keeps the newer answer as well.
      mode = "ok";
      const cached = await createSource(s.owner.session, s.owner.workspaceId);
      expect(cached.source).toMatchObject({ fromCache: true, latestDate: "2026-12-17" });
    },
  );

  it("is for editors and admins, on API datasets of their workspace", async () => {
    const s = await scene();
    const outsider = await workspace("outsider");
    expect((await refresh(s.viewer.session, s.dataset.id)).statusCode).toBe(403);
    expect((await refresh(outsider.session, s.dataset.id)).statusCode).toBe(404);
    expect((await refresh(null, s.dataset.id)).statusCode).toBe(401);
    expect((await refresh(s.owner.session, "not-an-id")).statusCode).toBe(404);
    const sample = await db.dataset.create({
      data: {
        workspaceId: s.owner.workspaceId,
        name: "Plain",
        columns: [],
        sourceType: "upload",
      },
    });
    expect((await refresh(s.owner.session, sample.id)).statusCode).toBe(404);
    expect(requests).toBe(0);
  });

  it("writes nothing when the editor loses the role while the provider answers", async () => {
    const s = await scene();
    const editor = await member(s.owner.workspaceId, "editor");
    duringFetch = async () => {
      await db.membership.updateMany({
        where: { workspaceId: s.owner.workspaceId, userId: editor.userId },
        data: { role: "viewer" },
      });
    };
    expect((await refresh(editor.session, s.dataset.id)).statusCode).toBe(403);
    expect((await readDataset(s.owner.session, s.dataset.id)).revision).toBe(1);
    expect(s.updates).toEqual([]);

    // The refused refresh does not keep others out.
    duringFetch = null;
    await waitOut(s.dataset.id);
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(200);
  });
});

describe("Duplicate as editable", () => {
  const duplicate = (session: string, datasetId: string) =>
    call(session, "POST", `/api/datasets/${datasetId}/duplicate`);

  it("copies the data into a dataset that can be edited and has no source", async () => {
    const s = await scene();
    const response = await duplicate(s.owner.session, s.dataset.id);
    expect(response.statusCode, response.body).toBe(201);
    const { dataset: copy } = datasetDuplicatedSchema.parse(response.json());
    expect(copy.name).toBe(`${s.dataset.name} (copy)`);
    const read = await readDataset(s.owner.session, copy.id);
    expect(read).toMatchObject({
      sourceType: "copy",
      readOnly: false,
      source: null,
      revision: 1,
      rowCount: 2,
    });
    expect((await readDatasetSnapshot(db, copy.id, 1))?.rows).toHaveLength(2);

    // A refresh of the original leaves the copy alone, and the copy itself cannot be refreshed.
    published["2026-12-17"] = { USD: 1.07, GBP: 0.832 };
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(200);
    expect((await readDataset(s.owner.session, copy.id)).rowCount).toBe(2);
    expect((await refresh(s.owner.session, copy.id)).statusCode).toBe(404);
  });

  it("gives the copy its own IDs, and its steps keep working after the original refreshes", async () => {
    const s = await scene();
    const [date, usd, gbp] = s.dataset.columns.map((column) => column.id);
    if (date === undefined || usd === undefined || gbp === undefined) throw new Error("columns");
    const [ratio, bucket, total, count] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // Every step type, naming dataset columns, a computed column, and an aggregate.
    const steps: PipelineStep[] = [
      { type: "filter", id: randomUUID(), condition: { columnId: usd, op: "gt", value: 1 } },
      { type: "computed", id: ratio, name: "Ratio", expression: "round(USD / GBP, 4)" },
      { type: "cast", id: randomUUID(), columnId: gbp, to: "string" },
      { type: "rename", id: randomUUID(), columnId: usd, name: "Dollar" },
      { type: "dateBucket", id: bucket, columnId: date, unit: "day" },
      {
        type: "groupBy",
        id: randomUUID(),
        by: [date],
        aggregates: [
          { id: total, op: "sum", columnId: ratio, name: "Total" },
          { id: count, op: "count" },
        ],
      },
      { type: "sort", id: randomUUID(), keys: [{ columnId: total, direction: "desc" }] },
    ];
    const saved = await call(s.owner.session, "PUT", `/api/datasets/${s.dataset.id}/pipeline`, {
      steps,
      basePipelineVersion: 0,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const response = await duplicate(s.owner.session, s.dataset.id);
    const { dataset: copy } = datasetDuplicatedSchema.parse(response.json());

    /** What the dataset's charts draw, by column name, and every ID it uses. */
    const inspect = async (datasetId: string) => {
      const { columns, pipeline } = await readDataset(s.owner.session, datasetId);
      const rows = await rowsOf(datasetId);
      const table = {
        columns,
        rows: rows.map((row): TableRow => ({ id: row.rowId, data: row.data as TableRow["data"] })),
      };
      const output = applyPipeline(table, pipeline);
      if (!output.ok) throw new Error(output.error.message);
      const ids = JSON.stringify([columns, pipeline, rows]).match(/[0-9a-f-]{36}/g) ?? [];
      return {
        ids: new Set(ids),
        names: columns.map(({ id: _, ...column }) => column),
        drawn: output.table.rows.map((row) =>
          output.table.columns.map((column) => [column.name, row.data[column.id]]),
        ),
      };
    };
    const [original, copied] = [await inspect(s.dataset.id), await inspect(copy.id)];
    expect(original.drawn).toHaveLength(2);
    expect(copied.drawn).toEqual(original.drawn);
    expect(copied.names).toEqual(original.names);
    expect(copied.ids.size).toBe(original.ids.size);
    expect([...copied.ids].filter((id) => original.ids.has(id))).toEqual([]);

    // The original gets another day and keeps its IDs; the copy stays as it was and still works.
    published["2026-12-17"] = { USD: 1.07, GBP: 0.832 };
    await waitOut(s.dataset.id);
    expect((await refresh(s.owner.session, s.dataset.id)).statusCode).toBe(200);
    const refreshed = await inspect(s.dataset.id);
    expect(refreshed.drawn).toHaveLength(3);
    expect([...original.ids].every((id) => refreshed.ids.has(id))).toBe(true);
    expect(await inspect(copy.id)).toEqual(copied);
  });

  it("is for editors and admins of the workspace", async () => {
    const s = await scene();
    const outsider = await workspace("copier");
    expect((await duplicate(s.viewer.session, s.dataset.id)).statusCode).toBe(403);
    expect((await duplicate(outsider.session, s.dataset.id)).statusCode).toBe(404);
  });
});
