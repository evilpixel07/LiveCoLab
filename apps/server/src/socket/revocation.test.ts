import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE, SESSION_IDLE_TTL_MS, hashSessionToken } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { TEST_BROADCAST, broadcastToChart, listen, openSocket } from "../test/socket.js";
import { chartRoom } from "./chart-room.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
// A short sweep interval so expiry cut-off is observable here; production uses 30 s.
const SWEEP_MS = 200;
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  sessionSweepIntervalMs: SWEEP_MS,
});
const url = await listen(app);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const opened: Socket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.close();
});

/** AC-AUTH-02-3 and AC-AUTH-06-2 (PROPOSAL): a cut-off takes effect within 2 seconds. */
const CUTOFF_LIMIT_MS = 2000;
const PASSWORD = "a long enough password";

interface Account {
  id: string;
  email: string;
  session: string;
}

async function register(label: string): Promise<Account> {
  const email = `${label}-${randomUUID()}@example.com`;
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: { email, displayName: `${label} tester`, password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  return {
    id: response.json<{ user: { id: string } }>().user.id,
    email,
    session: cookieValue(response, SESSION_COOKIE),
  };
}

/** A second session for the same user, as from another browser. */
async function login(account: Account): Promise<string> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: account.email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return cookieValue(response, SESSION_COOKIE);
}

/** A workspace with an admin, an editor, and a viewer, and one chart. */
async function team() {
  const admin = await register("admin");
  const editor = await register("editor");
  const viewer = await register("viewer");
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Revocation team" },
    cookies: { [SESSION_COOKIE]: admin.session },
  });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
  const chart = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: editor.session },
  });
  expect(chart.statusCode).toBe(201);
  const chartId = chart.json<{ chart: { id: string } }>().chart.id;
  return { admin, editor, viewer, workspaceId, chartId };
}

/** A connected socket that has joined the chart, recording what it receives. */
interface Client {
  socket: Socket;
  broadcasts: number[];
  accessChanges: unknown[];
}

async function joined(session: string, chartId: string, level: string): Promise<Client> {
  const socket = await openSocket(url, { session });
  opened.push(socket);
  const client: Client = { socket, broadcasts: [], accessChanges: [] };
  socket.on(TEST_BROADCAST, (payload: { seq: number }) => client.broadcasts.push(payload.seq));
  socket.on("access:changed", (payload: unknown) => client.accessChanges.push(payload));
  expect(await socket.emitWithAck("chart:join", { chartId })).toEqual({ ok: true, chartId, level });
  return client;
}

/** Resolves when the socket next receives `event`, or rejects after the cut-off limit. */
function next(socket: Socket, event: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`no ${event} within ${CUTOFF_LIMIT_MS} ms`));
    }, CUTOFF_LIMIT_MS);
    socket.once(event, (payload: unknown) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

/**
 * Broadcasts `seq` to the chart's room and waits until every client in `reached` has it, then a
 * little longer, so a socket that should not get it has had the same chance to.
 */
async function broadcast(chartId: string, seq: number, reached: Client[]): Promise<void> {
  broadcastToChart(app, chartId, seq);
  await expect
    .poll(() => reached.every((client) => client.broadcasts.includes(seq)), { timeout: 2000 })
    .toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
}

/** Runs `change`, then waits for `event` on `socket`; returns the payload and elapsed time. */
async function timed(
  label: string,
  socket: Socket,
  event: string,
  change: () => Promise<unknown>,
): Promise<unknown> {
  const arrived = next(socket, event);
  const start = performance.now();
  await change();
  const payload = await arrived;
  const elapsed = performance.now() - start;
  console.log(`cutoff latency, ${label}: ${elapsed.toFixed(1)} ms`);
  expect(elapsed).toBeLessThan(CUTOFF_LIMIT_MS);
  return payload;
}

async function roomSocketIds(chartId: string): Promise<string[]> {
  return (await app.io.in(chartRoom(chartId)).fetchSockets()).map((s) => s.id);
}

describe("session end", () => {
  it("logout disconnects that session's joined socket; the user's other session keeps receiving", async () => {
    const { editor, chartId } = await team();
    const otherSession = await login(editor);
    const loggedOut = await joined(editor.session, chartId, "edit");
    const other = await joined(otherSession, chartId, "edit");
    await broadcast(chartId, 1, [loggedOut, other]);

    const revoked = next(loggedOut.socket, "session:revoked");
    const reason = await timed("logout", loggedOut.socket, "disconnect", async () => {
      const response = await injectWithCsrf(app, {
        method: "POST",
        url: "/api/auth/logout",
        cookies: { [SESSION_COOKIE]: editor.session },
      });
      expect(response.statusCode).toBe(204);
    });

    expect(await revoked).toEqual({});
    expect(reason).toBe("io server disconnect");
    await broadcast(chartId, 2, [other]);
    expect(loggedOut.broadcasts).toEqual([1]);
    expect(other.broadcasts).toEqual([1, 2]);
    expect(other.socket.connected).toBe(true);
    expect(await roomSocketIds(chartId)).toEqual([other.socket.id]);
  });

  it("disconnects a socket whose session passes its absolute or idle expiry, without it sending anything", async () => {
    const { viewer, chartId } = await team();
    const idleSession = await login(viewer);
    const otherSession = await login(viewer);
    const absolute = await joined(viewer.session, chartId, "view");
    const idle = await joined(idleSession, chartId, "view");
    const other = await joined(otherSession, chartId, "view");
    await broadcast(chartId, 1, [absolute, idle, other]);

    const absoluteRevoked = next(absolute.socket, "session:revoked");
    const absoluteReason = await timed(
      `absolute expiry, ${SWEEP_MS} ms sweep`,
      absolute.socket,
      "disconnect",
      () =>
        db.session.update({
          where: { tokenHash: hashSessionToken(viewer.session) },
          data: { expiresAt: new Date(Date.now() - 1000) },
        }),
    );
    const idleRevoked = next(idle.socket, "session:revoked");
    const idleReason = await timed(
      `idle expiry, ${SWEEP_MS} ms sweep`,
      idle.socket,
      "disconnect",
      () =>
        db.session.update({
          where: { tokenHash: hashSessionToken(idleSession) },
          data: { lastSeenAt: new Date(Date.now() - SESSION_IDLE_TTL_MS - 1000) },
        }),
    );

    expect(await absoluteRevoked).toEqual({});
    expect(await idleRevoked).toEqual({});
    expect([absoluteReason, idleReason]).toEqual(["io server disconnect", "io server disconnect"]);
    await broadcast(chartId, 2, [other]);
    expect(absolute.broadcasts).toEqual([1]);
    expect(idle.broadcasts).toEqual([1]);
    expect(other.broadcasts).toEqual([1, 2]);
    expect(other.socket.connected).toBe(true);
  });
});

describe("recomputeChartAccess", () => {
  it("evicts a removed member's joined socket; members who kept access keep receiving", async () => {
    const { admin, editor, viewer, workspaceId, chartId } = await team();
    const removed = await joined(viewer.session, chartId, "view");
    const kept = await joined(editor.session, chartId, "edit");
    const adminClient = await joined(admin.session, chartId, "manage");
    await broadcast(chartId, 1, [removed, kept, adminClient]);

    const change = await timed("member removed", removed.socket, "access:changed", async () => {
      await db.membership.delete({
        where: { workspaceId_userId: { workspaceId, userId: viewer.id } },
      });
      await app.realtime.recomputeChartAccess({ workspaceId });
    });

    expect(change).toEqual({ chartId, level: "none" });
    expect(await roomSocketIds(chartId)).not.toContain(removed.socket.id);
    await broadcast(chartId, 2, [kept, adminClient]);
    expect(removed.broadcasts).toEqual([1]);
    expect(kept.broadcasts).toEqual([1, 2]);
    expect(adminClient.broadcasts).toEqual([1, 2]);
    // Only the chart subscription ends; the session is still valid.
    expect(removed.socket.connected).toBe(true);
    expect(kept.accessChanges).toEqual([]);
    expect(adminClient.accessChanges).toEqual([]);
    // A later join is refused too.
    expect(await removed.socket.emitWithAck("chart:join", { chartId })).toEqual({
      ok: false,
      code: "not_found",
    });
  });

  it("evicts every socket that lost view when a chart becomes restricted", async () => {
    const { admin, editor, viewer, chartId } = await team();
    const viewerClient = await joined(viewer.session, chartId, "view");
    const editorClient = await joined(editor.session, chartId, "edit");
    const adminClient = await joined(admin.session, chartId, "manage");

    const editorEvicted = next(editorClient.socket, "access:changed");
    const change = await timed(
      "chart restricted",
      viewerClient.socket,
      "access:changed",
      async () => {
        await db.chart.update({ where: { id: chartId }, data: { restricted: true } });
        await app.realtime.recomputeChartAccess({ chartId });
      },
    );

    expect(change).toEqual({ chartId, level: "none" });
    expect(await editorEvicted).toEqual({ chartId, level: "none" });
    expect(await roomSocketIds(chartId)).toEqual([adminClient.socket.id]);
    await broadcast(chartId, 1, [adminClient]);
    expect(viewerClient.broadcasts).toEqual([]);
    expect(editorClient.broadcasts).toEqual([]);
    expect(adminClient.accessChanges).toEqual([]);
  });

  it("tells a socket whose access drops from edit to view, and keeps it subscribed", async () => {
    const { editor, workspaceId, chartId } = await team();
    const editorSecond = await login(editor);
    const first = await joined(editor.session, chartId, "edit");
    const second = await joined(editorSecond, chartId, "edit");
    await broadcast(chartId, 1, [first, second]);

    const secondChanged = next(second.socket, "access:changed");
    const change = await timed("edit to view", first.socket, "access:changed", async () => {
      await db.membership.update({
        where: { workspaceId_userId: { workspaceId, userId: editor.id } },
        data: { role: "viewer" },
      });
      await app.realtime.recomputeChartAccess({ userId: editor.id });
    });

    expect(change).toEqual({ chartId, level: "view" });
    expect(await secondChanged).toEqual({ chartId, level: "view" });
    await broadcast(chartId, 2, [first, second]);
    expect(first.broadcasts).toEqual([1, 2]);
    const [stored] = await app.io.in(chartRoom(chartId)).fetchSockets();
    expect(stored?.data.charts).toEqual({ [chartId]: "view" });
    // Nothing changed this time, so nothing is sent.
    await app.realtime.recomputeChartAccess({ userId: editor.id });
    await broadcast(chartId, 3, [first, second]);
    expect(first.accessChanges).toEqual([{ chartId, level: "view" }]);
  });
});
