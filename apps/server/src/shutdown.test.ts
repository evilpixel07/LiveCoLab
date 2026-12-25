import { randomUUID } from "node:crypto";
import type { OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { SESSION_COOKIE } from "./auth/session.js";
import { createDb } from "./db.js";
import { InFlight } from "./ops/in-flight.js";
import { shutDown } from "./shutdown.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "./test/http.js";
import { listen, openSocket } from "./test/socket.js";

// Graceful shutdown on SIGTERM (ARCHITECTURE.md section 13, V-RTV-06-4 integration part): an
// operation received before the shutdown is committed and acknowledged before the server closes.

const db = createDb(process.env.DATABASE_URL ?? "");
const opened: Socket[] = [];

afterAll(async () => {
  for (const socket of opened) socket.close();
  await db.$disconnect();
});

async function startApp() {
  const app = await buildApp({
    appOrigin: TEST_APP_ORIGIN,
    db,
    authRateLimits: NO_AUTH_RATE_LIMITS,
  });
  const url = await listen(app);
  const registered = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `shutdown-${randomUUID()}@example.com`,
      displayName: "Shutdown tester",
      password: "a long enough password",
    },
  });
  const session = cookieValue(registered, SESSION_COOKIE);
  const cookies = { [SESSION_COOKIE]: session };
  const workspace = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Shutdown" },
    cookies,
  });
  const workspaceId = workspace.json<{ workspace: { id: string } }>().workspace.id;
  const chart = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies,
  });
  const chartId = chart.json<{ chart: { id: string } }>().chart.id;
  const socket = await openSocket(url, { session });
  opened.push(socket);
  expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  return { app, url, session, chartId, socket };
}

function setTitle(chartId: string, value: string) {
  return {
    opId: randomUUID(),
    chartId,
    scope: "chart",
    baseRevision: 0,
    kind: "setField",
    target: "title",
    value,
  };
}

/** Waits until a database session is sleeping in the test trigger, so the operation is in flight. */
async function untilSleeping() {
  await expect
    .poll(
      async () =>
        (
          await db.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep'`
        )[0]?.n,
      { timeout: 5000, interval: 20 },
    )
    .toBeGreaterThan(0);
}

describe("graceful shutdown", () => {
  it("tells clients, refuses new connections, and acks the in-flight operation before closing", async () => {
    const { app, url, session, chartId, socket } = await startApp();
    const shutdownEvents: unknown[] = [];
    const disconnects: string[] = [];
    socket.on("server:shutdown", (payload: unknown) => shutdownEvents.push(payload));
    socket.on("disconnect", (reason) => disconnects.push(reason));

    // The trigger sleeps inside the operation's transaction, after it was applied.
    // Replaces what a run that was cut off left behind.
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION shutdown_test_slow() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$`);
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE TRIGGER shutdown_test_slow AFTER UPDATE ON operations FOR EACH ROW
      WHEN (NEW.chart_id = '${chartId}'::uuid) EXECUTE FUNCTION shutdown_test_slow()`);
    const op = setTitle(chartId, "Saved during shutdown");
    let ack: OpSubmitAck;
    try {
      const acked = socket.emitWithAck("op:submit", op) as Promise<OpSubmitAck>;
      await untilSleeping();

      const closing = shutDown(app);
      await expect.poll(() => shutdownEvents).toEqual([{}]);
      // No new connections while draining.
      await expect(openSocket(url, { session })).rejects.toThrow();

      ack = await acked;
      await closing;
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER IF EXISTS shutdown_test_slow ON operations");
      await db.$executeRawUnsafe("DROP FUNCTION IF EXISTS shutdown_test_slow()");
    }

    // Sent before the sockets were closed: the drain waited for it.
    expect(ack).toEqual({ ok: true, opId: op.opId, revision: 1 });
    expect(await db.operation.count({ where: { opId: op.opId } })).toBe(1);
    expect((await db.chart.findUniqueOrThrow({ where: { id: chartId } })).title).toBe(
      "Saved during shutdown",
    );
    // The server ended the connection. Depending on timing the client sees its disconnect packet or
    // only the closed transport; the web app reconnects after either (Socket.IO retries a closed
    // transport, and `reconnectAfterShutdown` a server disconnect after `server:shutdown`).
    await expect.poll(() => disconnects).toHaveLength(1);
    expect(["io server disconnect", "transport close"]).toContain(disconnects[0]);
    expect(app.server.listening).toBe(false);
  }, 20_000);

  it("closes at once when nothing is in flight", async () => {
    const { app, socket } = await startApp();
    const shutdownEvents: unknown[] = [];
    socket.on("server:shutdown", (payload: unknown) => shutdownEvents.push(payload));
    const started = Date.now();
    await shutDown(app);
    expect(Date.now() - started).toBeLessThan(1000);
    await expect.poll(() => shutdownEvents).toEqual([{}]);
    expect(app.server.listening).toBe(false);
  });
});

describe("InFlight", () => {
  it("waits for tracked work, and gives up after the timeout", async () => {
    const inFlight = new InFlight();
    expect(await inFlight.idle(10)).toBe(true);

    let finish: () => void = () => undefined;
    inFlight.track(new Promise<void>((resolve) => (finish = resolve)));
    inFlight.track(Promise.reject(new Error("rejected work still ends")));
    expect(inFlight.size).toBe(2);
    expect(await inFlight.idle(20)).toBe(false);
    expect(inFlight.size).toBe(1);

    const idle = inFlight.idle(5000);
    finish();
    expect(await idle).toBe(true);
    expect(inFlight.size).toBe(0);
  });
});
