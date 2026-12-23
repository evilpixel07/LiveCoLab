import { randomUUID } from "node:crypto";
import {
  publicChartResponseSchema,
  shareLinkCreatedResponseSchema,
  type SharedChart,
} from "@livecolab/shared";
import { io as connect, type Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import type { WorkspaceRole } from "../generated/prisma/enums.js";
import { SOCKET_EVENT_ACCESS } from "../socket/events.js";
import { clientAddress } from "../socket/server.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { uploadHelpers } from "../test/uploads.js";

// Opening a share link, over HTTP and live (V-COL-05-2, V-COL-05-3, V-SEC-03-1, V-SEC-05-1,
// V-SEC-07-1, V-SEC-09-1, PRD D62).

const db = createDb(process.env.DATABASE_URL ?? "");
const options = { appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS };
const app = await buildApp({
  ...options,
  sharedViewRateLimit: { max: 10_000, timeWindowMs: 60_000 },
});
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

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
function call(session: string | null, method: Method, path: string, payload?: object) {
  const cookies: Record<string, string> = session === null ? {} : { [SESSION_COOKIE]: session };
  if (method === "GET") return app.inject({ method, url: path, cookies });
  return injectWithCsrf(app, { method, url: path, cookies, ...(payload && { payload }) });
}

/** Connects like a shared page and records what it receives. */
function view(
  token: string,
  { session, version, to = url }: { session?: string; version?: string; to?: string } = {},
) {
  const socket = connect(`${to}/view`, {
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
    auth: { token, ...(version !== undefined && { version }) },
    extraHeaders: {
      origin: TEST_APP_ORIGIN,
      ...(session !== undefined && { cookie: `${SESSION_COOKIE}=${session}` }),
    },
  });
  sockets.push(socket);
  const charts: SharedChart[] = [];
  const events: unknown[] = [];
  socket.on("view:chart", (chart: SharedChart) => charts.push(chart));
  socket.onAny((name: string, payload: unknown) => {
    if (name !== "view:chart") events.push([name, payload]);
  });
  socket.on("disconnect", () => events.push("disconnected"));
  const result = new Promise<string>((resolve) => {
    socket.once("connect", () => resolve("connected"));
    socket.once("connect_error", (err) => resolve(err.message));
  });
  return { socket, charts, events, result };
}
const ended = (reason: string) => [["view:ended", { reason }], "disconnected"];

async function scene(label: string) {
  const owner = await workspace(label);
  const { session, workspaceId } = owner;
  const made = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    title: label,
  });
  const { chart } = made.json<{ chart: { id: string; dataset: { id: string } } }>();
  const chartId = chart.id;
  const datasetId = chart.dataset.id;
  const link = async (body: object = {}) => {
    const created = await call(session, "POST", `/api/charts/${chartId}/share-links`, {
      type: "link",
      audience: "public",
      ...body,
    });
    const { link: summary, url: address } = shareLinkCreatedResponseSchema.parse(created.json());
    return { id: summary.id, token: address.split("/").at(-1) ?? "" };
  };
  const editor = await openSocket(url, { session });
  sockets.push(editor);
  expect(await editor.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  const edit = async (op: object) => {
    const base = { opId: randomUUID(), chartId, baseRevision: 1_000 };
    expect(await editor.emitWithAck("op:submit", { ...base, ...op })).toMatchObject({ ok: true });
  };
  const set = (target: string, value: unknown) =>
    edit({ scope: "chart", kind: "setField", target, value });
  const dataset = await db.dataset.findUniqueOrThrow({ where: { id: datasetId } });
  const [month = "", visits = ""] = (dataset.columns as { id: string }[]).map(({ id }) => id);
  const rows = await db.datasetRow.findMany({
    where: { datasetId },
    orderBy: { position: "asc" },
  });
  const setCell = (row: number, value: unknown) =>
    edit({
      scope: "dataset",
      kind: "setCell",
      target: { datasetId, rowId: rows[row]?.rowId, columnId: visits },
      value,
    });
  const member = async (role: WorkspaceRole) => {
    const user = await register(role);
    await db.membership.create({ data: { workspaceId, userId: user.userId, role } });
    return user;
  };
  return { ...owner, chartId, datasetId, link, set, setCell, month, visits, rows, member };
}

const open = (token: string, session: string | null = null) =>
  call(session, "GET", `/api/public/${token}/chart`);

describe("what a public link shows", () => {
  it("is the chart's plotted columns and settings, and nothing about people or the data", async () => {
    const s = await scene("payload");
    // A column that is not plotted, a filter on it, and a comparison.
    const secret = { id: randomUUID(), name: "Secret", type: "string" };
    const dataset = await db.dataset.findUniqueOrThrow({ where: { id: s.datasetId } });
    await db.dataset.update({
      where: { id: s.datasetId },
      data: { columns: [...(dataset.columns as object[]), secret] as object[] },
    });
    for (const [at, row] of s.rows.entries()) {
      await db.datasetRow.updateMany({
        where: { datasetId: s.datasetId, rowId: row.rowId },
        data: { data: { ...(row.data as object), [secret.id]: at === 0 ? "hide me" : "keep" } },
      });
    }
    await s.set("filters.shared", [{ columnId: secret.id, op: "eq", value: "keep" }]);
    const { config } = await db.chart.findUniqueOrThrow({ where: { id: s.chartId } });
    const comparison = { datasetId: s.datasetId, joinColumnId: s.month };
    await db.chart.update({
      where: { id: s.chartId },
      data: { config: { ...(config as object), comparison } },
    });
    const { token } = await s.link();
    const response = await open(token);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const { chart, app: where } = publicChartResponseSchema.strict().parse(response.json());
    expect(where).toBeNull();
    expect(Object.keys(chart).sort()).toEqual(
      ["columns", "config", "failed", "filtered", "rows", "title", "type", "version"].sort(),
    );
    expect(chart).toMatchObject({ title: "payload", type: "bar", failed: false, filtered: true });
    expect(chart.columns.map(({ id }) => id)).toEqual([s.month, s.visits]);
    expect(chart.rows).toEqual(
      s.rows.slice(1).map((row, at) => ({ id: String(at), data: row.data })),
    );
    expect(Object.keys(chart.config)).toEqual(["encoding"]);
    const { email } = await db.user.findUniqueOrThrow({ where: { id: s.userId } });
    const hidden = [
      ...["Secret", "hide me", "keep", secret.id, "Sample data", "payload tester", email],
      ...[s.userId, s.workspaceId, s.chartId, s.datasetId, ...s.rows.map((row) => row.rowId)],
    ];
    for (const text of hidden) expect(response.body, text).not.toContain(text);
  });

  it("is the output of the dataset's steps, and says when they cannot run", async () => {
    const s = await scene("steps");
    const { token } = await s.link();
    const filter = { columnId: s.visits, op: "gt", value: 150 };
    await db.dataset.update({
      where: { id: s.datasetId },
      data: { pipeline: [{ id: randomUUID(), type: "filter", condition: filter }], revision: 2 },
    });
    const first = (await open(token)).json<{ chart: SharedChart }>().chart;
    expect(first).toMatchObject({ failed: false, filtered: false, version: "0.2" });
    expect(first.rows.map((row) => row.data[s.visits])).toEqual([170, 155]);
    await db.dataset.update({ where: { id: s.datasetId }, data: { pipeline: ["?"], revision: 3 } });
    expect((await open(token)).json()).toMatchObject({ chart: { failed: true, rows: [] } });
  });

  it("is over once the link is revoked, expired, or was never one", async () => {
    const s = await scene("gone");
    const [revoked, expired] = [await s.link(), await s.link({ expiresInDays: 1 })];
    expect((await open(expired.token)).statusCode).toBe(200);
    await call(s.session, "DELETE", `/api/share-links/${revoked.id}`);
    await db.shareLink.update({ where: { id: expired.id }, data: { expiresAt: new Date() } });
    for (const token of [revoked.token, expired.token, "x".repeat(43), "short"]) {
      const response = await open(token, s.session);
      expect([response.statusCode, response.json()]).toEqual([404, { error: "gone" }]);
      expect(await view(token).result).toBe("gone");
    }
  });
});

describe("a members link", () => {
  it("needs a session and view access, and never gives more", async () => {
    const s = await scene("members");
    const { token } = await s.link({ audience: "members" });
    const [viewer, outsider] = [await s.member("viewer"), await register("outsider")];
    const answers = async () =>
      Promise.all(
        [null, outsider.session, viewer.session, s.session].map(async (session) => {
          const socket = view(token, session === null ? {} : { session });
          return [(await open(token, session)).statusCode, await socket.result];
        }),
      );
    const [no, denied, yes] = [
      [401, "unauthenticated"],
      [403, "forbidden"],
      [200, "connected"],
    ];
    expect(await answers()).toEqual([no, denied, yes, yes]);
    const { workspaceId, chartId } = s;
    expect((await open(token, viewer.session)).json()).toMatchObject({
      app: { workspaceId, chartId },
    });
    await db.chart.update({ where: { id: chartId }, data: { restricted: true } });
    expect(await answers()).toEqual([no, denied, denied, yes]);
    await db.chartAccess.create({ data: { chartId, userId: viewer.userId, level: "view" } });
    expect(await answers()).toEqual([no, denied, yes, yes]);
  });

  it("cuts a viewer off when they lose access or sign out, but not a public viewer", async () => {
    const s = await scene("cutoff");
    const { token } = await s.link({ audience: "members" });
    const people = [await s.member("viewer"), await s.member("viewer"), await s.member("viewer")];
    const [signedOut, removed, restricted] = people.map(({ session }) => view(token, { session }));
    const anyone = view((await s.link()).token);
    if (!signedOut || !removed || !restricted) throw new Error("viewers missing");
    const all = [signedOut, removed, restricted, anyone];
    expect(await Promise.all(all.map((one) => one.result))).toEqual(all.map(() => "connected"));
    await vi.waitFor(() => expect(all.map((one) => one.charts.length)).toEqual([1, 1, 1, 1]));

    await call(people[0]?.session ?? "", "POST", "/api/auth/logout");
    await vi.waitFor(() => expect(signedOut.events).toEqual(ended("unauthenticated")));
    const path = `/api/workspaces/${s.workspaceId}/members/${people[1]?.userId}`;
    expect((await call(s.session, "DELETE", path)).statusCode).toBeLessThan(300);
    await vi.waitFor(() => expect(removed.events).toEqual(ended("forbidden")));
    expect(restricted.events).toEqual([]);
    const access = await call(s.session, "PUT", `/api/charts/${s.chartId}/access`, {
      restricted: true,
      overrides: [],
    });
    expect(access.statusCode, access.body).toBe(200);
    await vi.waitFor(() => expect(restricted.events).toEqual(ended("forbidden")));
    // The owner chose that public links outlast a restriction (PRD D61).
    expect(anyone.events).toEqual([]);
    expect(anyone.socket.connected).toBe(true);
  });
});

describe("a live viewer", () => {
  it("gets the chart only when it changed, after every kind of change", async () => {
    const s = await scene("live");
    const { token } = await s.link();
    const { chart } = (await open(token)).json<{ chart: SharedChart }>();
    const { charts, result, events } = view(token, { version: chart.version });
    expect(await result).toBe("connected");
    const latest = (expected: object) =>
      vi.waitFor(() => expect(charts.at(-1)).toMatchObject(expected), 5000);

    await s.setCell(0, 999);
    // Opened at the current version, so this is the first copy it was sent.
    await latest({ version: "0.2" });
    expect(charts).toHaveLength(1);
    expect(charts[0]?.rows[0]?.data[s.visits]).toBe(999);
    await s.set("title", "Renamed");
    await latest({ title: "Renamed" });
    await s.set("filters.shared", [{ columnId: s.visits, op: "gt", value: 160 }]);
    await latest({ filtered: true, rows: [{ id: "0" }, { id: "1" }] });

    const steps = [
      { id: randomUUID(), type: "filter", condition: { columnId: s.visits, op: "gt", value: 900 } },
    ];
    const saved = await call(s.session, "PUT", `/api/datasets/${s.datasetId}/pipeline`, {
      steps,
      basePipelineVersion: 0,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    await latest({ rows: [{ id: "0" }] });
    const restored = await call(s.session, "POST", `/api/charts/${s.chartId}/versions/1/restore`);
    expect(restored.statusCode, restored.body).toBe(200);
    await latest({ title: "live", filtered: false });
    expect(charts.at(-1)?.rows).toHaveLength(4);

    const other = await call(s.session, "POST", `/api/datasets/${s.datasetId}/duplicate`);
    const copy = other.json<{ dataset: { id: string } }>().dataset.id;
    const before = charts.at(-1)?.version;
    const switched = await call(s.session, "PATCH", `/api/charts/${s.chartId}`, {
      datasetId: copy,
    });
    expect(switched.statusCode, switched.body).toBe(200);
    await vi.waitFor(() => expect(charts.at(-1)?.version).not.toBe(before), 5000);
    expect(events).toEqual([]);
  }, 30_000);

  it("gets a burst of edits as a few copies that end on the last value", async () => {
    const s = await scene("burst");
    const { charts, result } = view((await s.link()).token);
    await result;
    await vi.waitFor(() => expect(charts).toHaveLength(1));
    for (let value = 1; value <= 20; value += 1) await s.setCell(0, value);
    await vi.waitFor(() => expect(charts.at(-1)?.rows[0]?.data[s.visits]).toBe(20), 5000);
    expect(charts.length).toBeLessThan(20);
    const versions = charts.map(({ version }) => Number(version.split(".")[1]));
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it("is cut off when the link is revoked, expires, or is deleted, and others are not", async () => {
    const s = await scene("ending");
    const links = [
      await s.link(),
      await s.link({ expiresInDays: 1 }),
      await s.link(),
      await s.link(),
    ];
    await db.shareLink.update({
      where: { id: links[1]?.id ?? "" },
      data: { expiresAt: new Date(Date.now() + 1500) },
    });
    const [revoked, expiring, deleted, kept] = links.map(({ token }) => view(token));
    if (!revoked || !expiring || !deleted || !kept) throw new Error("viewers missing");
    const all = [revoked, expiring, deleted, kept];
    await Promise.all(all.map((one) => one.result));
    await vi.waitFor(() => expect(all.map((one) => one.charts.length)).toEqual([1, 1, 1, 1]));
    const started = performance.now();
    await call(s.session, "DELETE", `/api/share-links/${links[0]?.id}`);
    await vi.waitFor(() => expect(revoked.events).toEqual(ended("gone")));
    expect(performance.now() - started).toBeLessThan(2000);
    // At the expiry itself, not at the next 30 s sweep.
    await vi.waitFor(() => expect(expiring.events).toEqual(ended("gone")), 3500);
    await db.shareLink.delete({ where: { id: links[2]?.id ?? "" } });
    await app.realtime.sweepEndedShareLinks();
    await vi.waitFor(() => expect(deleted.events).toEqual(ended("gone")));
    expect(kept.events).toEqual([]);
  });
});

describe("a token viewer", () => {
  it("cannot write or read anything else, by event or by request", async () => {
    const s = await scene("readonly");
    const { token } = await s.link();
    const target = { datasetId: s.datasetId, rowId: s.rows[0]?.rowId, columnId: s.visits };
    const payload = {
      ...{
        opId: randomUUID(),
        chartId: s.chartId,
        baseRevision: 1_000,
        workspaceId: s.workspaceId,
      },
      ...{ scope: "dataset", kind: "setCell", target, value: 1, body: "hi" },
    };
    for (const event of Object.keys(SOCKET_EVENT_ACCESS)) {
      const { socket, events, result } = view(token);
      expect(await result).toBe("connected");
      let answered = false;
      socket.emit(event, payload, () => (answered = true));
      await vi.waitFor(() => expect(events, event).toEqual(["disconnected"]));
      expect(answered, event).toBe(false);
    }
    const requests = [
      ["GET", `/api/charts/${s.chartId}`],
      ["GET", `/api/charts/${s.chartId}/versions`],
      ["GET", `/api/datasets/${s.datasetId}/rows`],
      ["GET", `/api/datasets/${s.datasetId}`],
      ["GET", `/api/workspaces/${s.workspaceId}`],
      ["PATCH", `/api/charts/${s.chartId}`],
      ["POST", `/api/charts/${s.chartId}/annotations`],
      ["POST", `/api/charts/${s.chartId}/versions/1/restore`],
      ["PUT", `/api/datasets/${s.datasetId}/pipeline`],
      ["DELETE", `/api/share-links/${(await s.link()).id}`],
    ] as const;
    for (const [method, path] of requests) {
      for (const secret of [null, token]) {
        expect((await call(secret, method, path, {})).statusCode, path).toBe(401);
      }
    }
    expect((await call(null, "POST", `/api/public/${token}/chart`, {})).statusCode).toBe(404);
    const stored = await db.dataset.findUniqueOrThrow({ where: { id: s.datasetId } });
    expect(stored.revision).toBe(1);
  });

  it("is limited per address, over HTTP and by socket", async () => {
    const s = await scene("limits");
    const { token } = await s.link();
    const limited = await buildApp({
      ...options,
      sharedViewRateLimit: { max: 3, timeWindowMs: 60_000 },
    });
    try {
      const to = await listen(limited);
      const codes = [];
      const results = [];
      for (let n = 0; n < 4; n += 1) {
        const response = await limited.inject({ url: `/api/public/${token}/chart` });
        codes.push(response.statusCode);
        results.push(await view(token, { to }).result);
      }
      expect(codes).toEqual([200, 200, 200, 429]);
      expect(results).toEqual(["connected", "connected", "connected", "rate_limited"]);
    } finally {
      await limited.close();
    }
  });
});

describe("clientAddress", () => {
  it("counts trusted proxies from the right, so a client cannot choose its address", () => {
    const from = (forwarded: string | undefined, hops: number) =>
      clientAddress({ headers: { "x-forwarded-for": forwarded }, address: "10.0.0.1" }, hops);
    expect(from("1.1.1.1, 2.2.2.2", 0)).toBe("10.0.0.1");
    expect(from("1.1.1.1, 2.2.2.2", 1)).toBe("2.2.2.2");
    expect(from("2.2.2.2", 3)).toBe("2.2.2.2");
    expect(from(undefined, 1)).toBe("10.0.0.1");
  });
});
