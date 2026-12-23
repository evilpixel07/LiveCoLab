import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  CURSOR_RATE_LIMIT,
  presenceColor,
  type PresenceCursorEvent,
  type PresenceStatePayload,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import type { Db } from "../db.js";
import { PrismaClient } from "../generated/prisma/client.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first. Every
// query is counted, so the cursor tests can show that cursors never reach the database.
const client = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? "" }),
  log: [{ emit: "event", level: "query" }],
});
const queries: string[] = [];
client.$on("query", ({ query }) => {
  // The version checkpoints look for idle charts every 10 s, whatever the cursors do.
  if (!/FROM charts\s+WHERE last_op_at IS NOT NULL/.test(query)) queries.push(query);
});
const db = client as unknown as Db;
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
  name: string;
  session: string;
}

async function register(name: string): Promise<Account> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `${name.replace(/\W/g, "")}-${randomUUID()}@example.com`,
      displayName: name,
      password: "a long enough password",
    },
  });
  expect(response.statusCode).toBe(201);
  return {
    id: response.json<{ user: { id: string } }>().user.id,
    name,
    session: cookieValue(response, SESSION_COOKIE),
  };
}

function post(account: Account, path: string, payload: object) {
  return injectWithCsrf(app, {
    method: "POST",
    url: path,
    payload,
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

/** A connected socket that records the presence lists and cursors it receives. */
interface Client {
  socket: Socket;
  states: PresenceStatePayload[];
  cursors: PresenceCursorEvent[];
}

async function connect(account: Account): Promise<Client> {
  const socket = await openSocket(url, { session: account.session });
  opened.push(socket);
  const client: Client = { socket, states: [], cursors: [] };
  socket.on("presence:state", (state: PresenceStatePayload) => client.states.push(state));
  socket.on("presence:cursor", (cursor: PresenceCursorEvent) => client.cursors.push(cursor));
  return client;
}

async function joined(account: Account, chartId: string): Promise<Client> {
  const client = await connect(account);
  const ack = await client.socket.emitWithAck("chart:join", { chartId });
  expect(ack).toMatchObject({ ok: true, chartId });
  return client;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The client's latest list for the chart, as user names, once it satisfies `wanted`: 2 s at most (AC-COL-01-1). */
async function listOf(client: Client, chartId: string, wanted: (names: string[]) => boolean) {
  const deadline = Date.now() + 2000;
  for (;;) {
    const latest = client.states.filter((state) => state.chartId === chartId).at(-1);
    const names = latest?.users.map((user) => user.name) ?? [];
    if (latest !== undefined && wanted(names)) return latest;
    if (Date.now() > deadline) {
      throw new Error(`presence list not reached within 2 s; last: ${JSON.stringify(names)}`);
    }
    await sleep(10);
  }
}

const exactly = (expected: string[]) => (names: string[]) =>
  JSON.stringify(names) === JSON.stringify(expected);

let admin: Account;
let editor: Account;
let viewer: Account;
let workspaceId: string;

beforeAll(async () => {
  admin = await register("Ada Admin");
  editor = await register("Eve Editor");
  viewer = await register("Vic Viewer");
  const created = await post(admin, "/api/workspaces", { name: "Presence team" });
  workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
});

async function createChart(): Promise<string> {
  const response = await post(admin, `/api/workspaces/${workspaceId}/charts`, { type: "bar" });
  expect(response.statusCode).toBe(201);
  return response.json<{ chart: { id: string } }>().chart.id;
}

describe("presence:state", () => {
  it("lists everyone on the chart for everyone there on each join, once per person", async () => {
    const chartId = await createChart();
    const otherChartId = await createChart();
    const elsewhere = await joined(admin, otherChartId);

    const vic = await joined(viewer, chartId);
    const first = await listOf(vic, chartId, exactly(["Vic Viewer"]));
    expect(first.users).toEqual([
      { userId: viewer.id, name: "Vic Viewer", color: presenceColor(viewer.id) },
    ]);

    const eve = await joined(editor, chartId);
    for (const member of [vic, eve]) {
      const state = await listOf(member, chartId, exactly(["Eve Editor", "Vic Viewer"]));
      expect(state.users.map((user) => [user.userId, user.color])).toEqual([
        [editor.id, presenceColor(editor.id)],
        [viewer.id, presenceColor(viewer.id)],
      ]);
    }

    // A second tab of the same person: the list still names them once.
    const eveAgain = await joined(editor, chartId);
    await listOf(eveAgain, chartId, exactly(["Eve Editor", "Vic Viewer"]));
    expect(vic.states.at(-1)?.users).toHaveLength(2);

    // Nothing about this chart reaches a socket on another chart.
    expect(elsewhere.states.every((state) => state.chartId === otherChartId)).toBe(true);
  });

  it("drops a person when their last socket leaves the chart", async () => {
    const chartId = await createChart();
    const vic = await joined(viewer, chartId);
    const eve = await joined(editor, chartId);
    const eveAgain = await joined(editor, chartId);
    await listOf(vic, chartId, exactly(["Eve Editor", "Vic Viewer"]));

    expect(await eve.socket.emitWithAck("chart:leave", { chartId })).toEqual({ ok: true });
    const sent = vic.states.length;
    await sleep(100);
    // Their other tab is still there.
    for (const state of vic.states.slice(sent)) expect(state.users).toHaveLength(2);

    expect(await eveAgain.socket.emitWithAck("chart:leave", { chartId })).toEqual({ ok: true });
    await listOf(vic, chartId, exactly(["Vic Viewer"]));
  });

  it("drops a person whose socket disconnects", async () => {
    const chartId = await createChart();
    const ada = await joined(admin, chartId);
    const vic = await joined(viewer, chartId);
    await listOf(ada, chartId, exactly(["Ada Admin", "Vic Viewer"]));

    vic.socket.close();

    await listOf(ada, chartId, exactly(["Ada Admin"]));
  });

  it("drops a person who loses access to the chart", async () => {
    const chartId = await createChart();
    const ada = await joined(admin, chartId);
    await joined(viewer, chartId);
    await listOf(ada, chartId, exactly(["Ada Admin", "Vic Viewer"]));

    await db.chart.update({ where: { id: chartId }, data: { restricted: true } });
    await app.realtime.recomputeChartAccess({ chartId });

    await listOf(ada, chartId, exactly(["Ada Admin"]));
  });

  it("is not sent after a refused join", async () => {
    const chartId = await createChart();
    const ada = await joined(admin, chartId);
    await listOf(ada, chartId, exactly(["Ada Admin"]));
    const outsider = await register("Out Sider");
    const stranger = await connect(outsider);

    const sent = ada.states.length;
    expect(await stranger.socket.emitWithAck("chart:join", { chartId })).toEqual({
      ok: false,
      code: "not_found",
    });
    await sleep(100);
    expect(ada.states.length).toBe(sent);
    expect(stranger.states).toEqual([]);
  });
});

describe("presence:cursor", () => {
  it("passes a cursor to the chart's other viewers only, and never asks the database", async () => {
    const chartId = await createChart();
    const otherChartId = await createChart();
    const before = queries.length;
    const vic = await joined(viewer, chartId);
    const eve = await joined(editor, chartId);
    const elsewhere = await joined(admin, otherChartId);
    // Joining reads the chart, so the counter does see this client's queries.
    expect(queries.length).toBeGreaterThan(before);
    await listOf(vic, chartId, exactly(["Eve Editor", "Vic Viewer"]));

    const quiet = queries.length;
    vic.socket.emit("presence:cursor", { chartId, x: 2.25, y: 41.5 });
    vic.socket.emit("presence:cursor", { chartId, x: null, y: null });
    await sleep(200);

    expect(eve.cursors).toEqual([
      { chartId, userId: viewer.id, x: 2.25, y: 41.5 },
      { chartId, userId: viewer.id, x: null, y: null },
    ]);
    expect(vic.cursors).toEqual([]);
    expect(elsewhere.cursors).toEqual([]);
    expect(queries.slice(quiet)).toEqual([]);
  });

  it("drops cursors for charts not joined and payloads that do not fit", async () => {
    const chartId = await createChart();
    const otherChartId = await createChart();
    const eve = await joined(editor, chartId);
    const vic = await joined(viewer, chartId);
    await listOf(eve, chartId, exactly(["Eve Editor", "Vic Viewer"]));

    for (const payload of [
      { chartId: otherChartId, x: 1, y: 1 },
      { chartId, x: 1, y: null },
      { chartId, x: "1", y: 1 },
      { chartId, x: 1, y: 1, userId: editor.id },
      { chartId: "not-a-chart", x: 1, y: 1 },
      { chartId },
      null,
    ]) {
      vic.socket.emit("presence:cursor", payload);
    }
    // A chart the viewer left takes no more cursors either.
    expect(await vic.socket.emitWithAck("chart:leave", { chartId })).toEqual({ ok: true });
    vic.socket.emit("presence:cursor", { chartId, x: 1, y: 1 });
    await sleep(200);

    expect(eve.cursors).toEqual([]);
  });

  it("drops a user's cursors past 20 per second", async () => {
    const chartId = await createChart();
    const eve = await joined(editor, chartId);
    const vic = await joined(viewer, chartId);
    await listOf(eve, chartId, exactly(["Eve Editor", "Vic Viewer"]));

    const quiet = queries.length;
    // 60 cursors in about 300 ms, 200 a second: spaced a little, so that what is missing was
    // dropped by the limit and not by a busy connection (moves are volatile).
    const started = performance.now();
    for (let at = 0; at < 60; at += 1) {
      vic.socket.emit("presence:cursor", { chartId, x: at, y: at });
      await sleep(5);
    }
    const seconds = (performance.now() - started) / 1000;
    await sleep(200);
    // The burst goes through, then only what 20 per second refills.
    expect(eve.cursors.length).toBeGreaterThanOrEqual(CURSOR_RATE_LIMIT.burst);
    expect(eve.cursors.length).toBeLessThanOrEqual(
      CURSOR_RATE_LIMIT.burst + Math.ceil(seconds * CURSOR_RATE_LIMIT.perSecond),
    );
    expect(eve.cursors.length).toBeLessThan(60);
    expect(eve.cursors[0]).toEqual({ chartId, userId: viewer.id, x: 0, y: 0 });

    // Sent 20 times a second, as the client does, every cursor goes through.
    await sleep(1000);
    eve.cursors.length = 0;
    for (let at = 0; at < 20; at += 1) {
      vic.socket.emit("presence:cursor", { chartId, x: at, y: 0 });
      await sleep(50);
    }
    await sleep(200);
    expect(eve.cursors.map((cursor) => cursor.x)).toEqual([...Array(20).keys()]);
    expect(queries.slice(quiet)).toEqual([]);
  });
});
