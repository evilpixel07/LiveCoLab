import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { Socket } from "socket.io-client";
import { io } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { connectRedis } from "../socket/cluster.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN } from "../test/http.js";
import { openSocket } from "../test/socket.js";
import { buildWorld, call, register, type Person, type World } from "../test/world.js";

// Two server processes with one Redis (V-DEP-05-1, ARCHITECTURE.md section 14). `a` and `b` are
// clients of different instances throughout. HTTP requests go to a third instance in this
// process, so every change made by one also has to reach both others.

const program = process.env.TEST_REDIS_SERVER ?? "";
if (process.env.CI !== undefined && program === "") {
  throw new Error("CI must set TEST_REDIS_SERVER, or nothing tests two instances.");
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

async function until<T>(what: string, check: () => T | Promise<T>, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

describe.skipIf(program === "")("two instances with one Redis", () => {
  const db = createDb(process.env.DATABASE_URL ?? "");
  const children: ChildProcess[] = [];
  let redisPort: number;
  let redis: ChildProcess;
  let urls: [string, string];
  let servers: [ChildProcess, ChildProcess];
  let app: Awaited<ReturnType<typeof buildApp>>;
  let world: World;
  let logs = "";

  function startRedis(): ChildProcess {
    const child = spawn(
      program,
      ["--port", String(redisPort), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
      { cwd: tmpdir(), stdio: "ignore" },
    );
    children.push(child);
    return child;
  }

  async function stop(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await exited;
  }

  async function startServer(): Promise<[string, ChildProcess]> {
    const port = await freePort();
    const child = spawn(
      process.execPath,
      ["--import", "tsx", fileURLToPath(new URL("../index.ts", import.meta.url))],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        env: {
          ...process.env,
          NODE_ENV: "test",
          HOST: "127.0.0.1",
          PORT: String(port),
          APP_ORIGIN: TEST_APP_ORIGIN,
          REDIS_URL: `redis://127.0.0.1:${redisPort}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.push(child);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => (logs += chunk.toString()));
    }
    const url = `http://127.0.0.1:${port}`;
    await until(
      "a server to start",
      () =>
        fetch(`${url}/healthz`).then(
          (response) => response.ok,
          () => false,
        ),
      30_000,
    );
    return [url, child];
  }

  beforeAll(async () => {
    expect(existsSync(program), "TEST_REDIS_SERVER").toBe(true);
    redisPort = await freePort();
    redis = startRedis();
    const [one, two] = await Promise.all([startServer(), startServer()]);
    urls = [one[0], two[0]];
    servers = [one[1], two[1]];
    app = await buildApp({
      appOrigin: TEST_APP_ORIGIN,
      db,
      authRateLimits: NO_AUTH_RATE_LIMITS,
      redisUrl: `redis://127.0.0.1:${redisPort}`,
    });
    await app.ready();
    world = await buildWorld(app, db, "scale");
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await Promise.all(children.map(stop));
    await db.$disconnect();
  });

  async function member(role: "viewer" | "editor"): Promise<Person> {
    const person = await register(app, role);
    await db.membership.create({
      data: { workspaceId: world.workspaceId, userId: person.id, role },
    });
    return person;
  }

  /** A client of one instance that has joined the chart, with everything it received. */
  async function client(url: string, person: Person) {
    const socket = await openSocket(url, { session: person.session });
    onTestFinished(() => void socket.close());
    const events: { event: string; payload: Record<string, unknown> }[] = [];
    socket.onAny((event: string, payload: Record<string, unknown>) =>
      events.push({ event, payload }),
    );
    expect(await socket.emitWithAck("chart:join", { chartId: world.chartId })).toMatchObject({
      ok: true,
    });
    const of = (event: string) =>
      events.filter((item) => item.event === event).map((item) => item.payload);
    return { socket, of };
  }

  const setCell = (value: number) => ({
    opId: randomUUID(),
    chartId: world.chartId,
    baseRevision: 0,
    kind: "setCell",
    scope: "dataset",
    target: {
      datasetId: world.datasetId,
      rowId: world.rowId,
      columnId: world.numberColumnId,
    },
    value,
  });

  const names = (state: Record<string, unknown> | undefined) =>
    ((state?.users ?? []) as { userId: string }[]).map((user) => user.userId).sort();

  it("deliver edits made on either to both, with revisions that have no gap", async () => {
    const editor = await member("editor");
    const a = await client(urls[0], world.admin);
    const b = await client(urls[1], editor);
    const before = await db.dataset.findUniqueOrThrow({ where: { id: world.datasetId } });
    const acks = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 === 0 ? a : b).socket.emitWithAck("op:submit", setCell(index)),
      ),
    );
    expect(acks.every((ack: { ok: boolean }) => ack.ok)).toBe(true);
    const expected = Array.from({ length: 20 }, (_, index) => before.revision + index + 1);
    const revisions = ({ of }: typeof a) =>
      of("op:applied")
        .map((op) => op.revision as number)
        .sort((x, y) => x - y);
    await until("20 edits on both", () =>
      [a, b].every((one) => one.of("op:applied").length === 20),
    );
    expect(revisions(a)).toEqual(expected);
    expect(revisions(b)).toEqual(expected);
  });

  it("list everyone on the chart, also when people join both at the same moment", async () => {
    for (let round = 0; round < 5; round += 1) {
      const people = await Promise.all([member("editor"), member("viewer")]);
      const [a, b] = await Promise.all([client(urls[0], people[0]), client(urls[1], people[1])]);
      const both = people.map((person) => person.id).sort();
      await until("both on both lists", () =>
        [a, b].every((one) => names(one.of("presence:state").at(-1)).join() === both.join()),
      );
      a.socket.close();
      await until("one left", () => names(b.of("presence:state").at(-1)).join() === people[1].id);
      b.socket.close();
      await until("nobody left", async () => {
        const sockets = await app.io.in(`chart:${world.chartId}`).fetchSockets();
        return sockets.length === 0;
      });
    }
  });

  it("cut off access and sessions on the other instance", async () => {
    const editor = await member("editor");
    const a = await client(urls[0], editor);
    const b = await client(urls[1], editor);
    const base = `/api/workspaces/${world.workspaceId}/members/${editor.id}`;
    const started = Date.now();
    expect((await call(app, world.admin, "PATCH", base, { role: "viewer" })).statusCode).toBe(200);
    await until("view only on both", () =>
      [a, b].every((one) => one.of("access:changed").at(-1)?.level === "view"),
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await b.socket.emitWithAck("op:submit", setCell(1))).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    expect((await call(app, world.admin, "DELETE", base)).statusCode).toBeLessThan(300);
    await until("no access on both", () =>
      [a, b].every((one) => one.of("access:changed").at(-1)?.level === "none"),
    );

    const other = await client(urls[1], await member("viewer"));
    const leaving = await member("viewer");
    const c = await client(urls[0], leaving);
    const d = await client(urls[1], leaving);
    expect((await call(app, leaving, "POST", "/api/auth/logout", {})).statusCode).toBeLessThan(300);
    await until("both signed out", () => !c.socket.connected && !d.socket.connected);
    expect(c.of("session:revoked")).toHaveLength(1);
    expect(d.of("session:revoked")).toHaveLength(1);
    expect(other.socket.connected).toBe(true);
  });

  it("send a changed chart to link viewers on the other instance, once", async () => {
    const viewer = io(`${urls[1]}/view`, {
      transports: ["websocket"],
      forceNew: true,
      reconnection: false,
      auth: { token: world.linkToken },
      extraHeaders: { origin: TEST_APP_ORIGIN },
    });
    onTestFinished(() => void viewer.close());
    const charts: unknown[] = [];
    viewer.on("view:chart", (chart) => charts.push(chart));
    await until("the first copy", () => charts.length === 1);
    const a = await client(urls[0], world.admin);
    expect(await a.socket.emitWithAck("op:submit", setCell(777))).toMatchObject({ ok: true });
    await until("the changed copy", () => charts.length > 1);
    expect(JSON.stringify(charts.at(-1))).toContain("777");
    await new Promise((done) => setTimeout(done, 700));
    expect(charts).toHaveLength(2);
  });

  it("share one limit per person", async () => {
    const editor = await member("editor");
    const [a, b] = await Promise.all([client(urls[0], editor), client(urls[1], editor)]);
    const started = performance.now();
    const acks: { ok: boolean; code?: string }[] = await Promise.all(
      Array.from({ length: 80 }, (_, index) =>
        (index % 2 === 0 ? a : b).socket.emitWithAck("op:submit", setCell(index)),
      ),
    );
    const seconds = (performance.now() - started) / 1000;
    const allowed = acks.filter((ack) => ack.code !== "rate_limited").length;
    expect(allowed).toBeGreaterThanOrEqual(30);
    // 30 at once and 10 a second: two separate limits would have let at least 60 through.
    expect(allowed).toBeLessThanOrEqual(31 + Math.ceil(seconds * 10));
    expect(allowed).toBeLessThan(60);
  });

  it("go on while Redis is away, and catch up when it is back", async () => {
    const editor = await member("editor");
    const a = await client(urls[0], world.admin);
    const b: Socket = io(urls[1], {
      transports: ["websocket"],
      forceNew: true,
      reconnectionDelay: 100,
      extraHeaders: { origin: TEST_APP_ORIGIN, cookie: `${SESSION_COOKIE}=${editor.session}` },
    });
    onTestFinished(() => void b.close());
    let connects = 0;
    b.on("connect", () => (connects += 1));
    await until("b to connect", () => connects === 1);

    await stop(redis);
    // An edit is still saved and answered, by an instance on its own.
    expect(await a.socket.emitWithAck("op:submit", setCell(4242))).toMatchObject({ ok: true });
    expect(servers.map((server) => server.exitCode)).toEqual([null, null]);
    redis = startRedis();
    // Its clients connect again, and joining again gives them what they missed.
    await until("b to connect again", () => connects === 2, 15_000);
    const snapshot = new Promise((done) => b.once("chart:snapshot", done));
    expect(await b.emitWithAck("chart:join", { chartId: world.chartId })).toMatchObject({
      ok: true,
    });
    expect(JSON.stringify(await snapshot)).toContain("4242");

    let crossed = "";
    b.on("op:applied", (op) => (crossed += JSON.stringify(op)));
    const again = await client(urls[0], world.admin);
    expect(await again.socket.emitWithAck("op:submit", setCell(4343))).toMatchObject({ ok: true });
    await until("edits to cross again", () => crossed.includes("4343"));
    expect(logs).not.toContain("Unhandled");
  }, 30_000);

  it("keep the Redis password out of the log when Redis refuses it", async () => {
    let written = "";
    const stream = { write: (line: string) => void (written += line) };
    const { log } = Fastify({ logger: { level: "trace", stream } });
    const clients = connectRedis(`redis://someone:pass-word-1@127.0.0.1:${redisPort}`, log);
    onTestFinished(() => clients.close());
    await until("the refusal to be logged", () => written.includes("Redis connection failed"));
    await expect(clients.commands.ping()).rejects.toThrow();
    expect(written).not.toContain("pass-word-1");
  });

  it("keep the other's people connected when one is stopped", async () => {
    const [a, b] = await Promise.all([
      client(urls[0], await member("viewer")),
      client(urls[1], await member("viewer")),
    ]);
    // Windows cannot deliver SIGTERM, so the instance in this process says it is stopping.
    const told: string[] = [];
    for (const one of [a, b]) one.socket.on("server:shutdown", () => told.push("told"));
    await app.drainRealtime(100);
    await new Promise((done) => setTimeout(done, 300));
    expect(told).toEqual([]);
    expect(a.socket.connected && b.socket.connected).toBe(true);
  });
});
