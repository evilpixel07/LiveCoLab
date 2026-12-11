import { randomUUID } from "node:crypto";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE, hashSessionToken } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { chartRoom } from "./chart-room.js";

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

function post(account: Account, path: string, payload: object) {
  return injectWithCsrf(app, {
    method: "POST",
    url: path,
    payload,
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

async function createChart(account: Account): Promise<string> {
  const response = await post(account, `/api/workspaces/${workspaceId}/charts`, { type: "bar" });
  expect(response.statusCode).toBe(201);
  return response.json<{ chart: { id: string } }>().chart.id;
}

/** A connected socket for the account that records every `chart:snapshot` it receives. */
async function connect(account: Account): Promise<{ socket: Socket; snapshots: unknown[] }> {
  const socket = await openSocket(url, { session: account.session });
  opened.push(socket);
  const snapshots: unknown[] = [];
  socket.on("chart:snapshot", (snapshot: unknown) => snapshots.push(snapshot));
  return { socket, snapshots };
}

function join(socket: Socket, payload: unknown): Promise<unknown> {
  return socket.emitWithAck("chart:join", payload);
}

async function roomSocketIds(chartId: string): Promise<string[]> {
  return (await app.io.in(chartRoom(chartId)).fetchSockets()).map((s) => s.id);
}

const NOT_FOUND = { ok: false, code: "not_found" };
const INVALID = { ok: false, code: "invalid" };

let admin: Account;
let editor: Account;
let viewer: Account;
let outsider: Account;
let workspaceId: string;
let chartId: string;
let restrictedChartId: string;

beforeAll(async () => {
  admin = await register("admin");
  editor = await register("editor");
  viewer = await register("viewer");
  outsider = await register("outsider");
  const created = await post(admin, "/api/workspaces", { name: "Live team" });
  workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
  await post(outsider, "/api/workspaces", { name: "Elsewhere" });
  chartId = await createChart(editor);
  restrictedChartId = await createChart(editor);
  await db.chart.update({ where: { id: restrictedChartId }, data: { restricted: true } });
});

describe("chart:join", () => {
  it("sends a member the same snapshot as GET /api/charts/:id, then joins the chart room", async () => {
    const { socket, snapshots } = await connect(viewer);

    const ack = await join(socket, { chartId });

    expect(ack).toEqual({ ok: true, chartId, level: "view" });
    const fromHttp = await app.inject({
      method: "GET",
      url: `/api/charts/${chartId}`,
      cookies: { [SESSION_COOKIE]: viewer.session },
    });
    expect(fromHttp.statusCode).toBe(200);
    // The snapshot event is sent before the ack, so it has already arrived.
    expect(snapshots).toEqual([{ chartId, ...fromHttp.json<object>() }]);
    const [member] = await app.io.in(chartRoom(chartId)).fetchSockets();
    expect(member?.id).toBe(socket.id);
    expect(member?.data.charts).toEqual({ [chartId]: "view" });
  });

  it("records each member's own level", async () => {
    for (const [account, level] of [
      [editor, "edit"],
      [admin, "manage"],
    ] as const) {
      const { socket } = await connect(account);
      expect(await join(socket, { chartId })).toEqual({ ok: true, chartId, level });
    }
  });

  it("gives non-members, members without view access, and unknown charts the same refusal", async () => {
    const outsiderSocket = await connect(outsider);
    const viewerSocket = await connect(viewer);

    const answers = [
      await join(outsiderSocket.socket, { chartId }),
      await join(outsiderSocket.socket, { chartId: restrictedChartId }),
      await join(viewerSocket.socket, { chartId: restrictedChartId }),
      await join(viewerSocket.socket, { chartId: randomUUID() }),
    ];

    for (const answer of answers) expect(answer).toEqual(NOT_FOUND);
    expect(outsiderSocket.snapshots).toEqual([]);
    expect(viewerSocket.snapshots).toEqual([]);
    expect(await roomSocketIds(restrictedChartId)).toEqual([]);
    expect(await roomSocketIds(chartId)).not.toContain(outsiderSocket.socket.id);
  });

  it("rejects invalid payloads without looking anything up", async () => {
    const { socket, snapshots } = await connect(admin);

    for (const payload of [
      { chartId: "not-a-uuid" },
      {},
      chartId,
      null,
      { chartId, workspaceId },
      { chartId: 7 },
    ]) {
      expect(await join(socket, payload), JSON.stringify(payload)).toEqual(INVALID);
    }
    expect(snapshots).toEqual([]);
  });

  it("removes a socket from the room when a later join finds its access gone", async () => {
    const lostChartId = await createChart(editor);
    const { socket } = await connect(viewer);
    expect(await join(socket, { chartId: lostChartId })).toMatchObject({ ok: true });
    expect(await roomSocketIds(lostChartId)).toEqual([socket.id]);

    await db.chart.update({ where: { id: lostChartId }, data: { restricted: true } });

    expect(await join(socket, { chartId: lostChartId })).toEqual(NOT_FOUND);
    expect(await roomSocketIds(lostChartId)).toEqual([]);
  });

  it("ends the socket's session when it was revoked after the handshake", async () => {
    const account = await register("revoked");
    const { socket, snapshots } = await connect(account);
    const revoked = new Promise((resolve) => socket.once("session:revoked", resolve));
    const disconnected = new Promise((resolve) => socket.once("disconnect", resolve));
    await db.session.update({
      where: { tokenHash: hashSessionToken(account.session) },
      data: { revokedAt: new Date() },
    });

    expect(await join(socket, { chartId })).toEqual({ ok: false, code: "unauthenticated" });
    expect(await revoked).toEqual({});
    expect(await disconnected).toBe("io server disconnect");
    expect(snapshots).toEqual([]);
  });
});

describe("chart:leave", () => {
  it("leaves a joined chart's room and refuses charts the socket has not joined", async () => {
    const { socket } = await connect(editor);
    expect(await join(socket, { chartId })).toMatchObject({ ok: true });

    expect(await socket.emitWithAck("chart:leave", { chartId })).toEqual({ ok: true });
    expect(await roomSocketIds(chartId)).not.toContain(socket.id);
    expect(await socket.emitWithAck("chart:leave", { chartId })).toEqual({
      ok: false,
      code: "not_joined",
    });
    expect(await socket.emitWithAck("chart:leave", { chartId: "nope" })).toEqual(INVALID);
  });
});
