import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { call, register, type Person } from "../test/world.js";
import { DEMO_LIFETIME_MS, DEMO_MAX_GUESTS, deleteExpiredGuests } from "./model.js";
import { DEMO_RATE_LIMIT } from "./routes.js";

const db = createDb(process.env.DATABASE_URL ?? "");
let app: FastifyInstance;
let url: string;

interface Demo extends Person {
  workspaceId: string;
  chartId: string;
}

async function openDemo(on = app): Promise<Demo> {
  const response = await call(on, null, "POST", "/api/demo", {});
  expect(response.statusCode).toBe(201);
  const body = response.json<{ user: { id: string }; workspaceId: string; chartId: string }>();
  return { ...body, id: body.user.id, session: cookieValue(response, SESSION_COOKIE) };
}

beforeAll(() => db.$connect());
// A new app each time: the limit per address is counted in it.
beforeEach(async () => {
  app = await buildApp({ db, appOrigin: TEST_APP_ORIGIN, authRateLimits: NO_AUTH_RATE_LIMITS });
  url = await listen(app);
  return () => app.close();
});
afterAll(() => db.$disconnect());

const later = () => new Date(Date.now() + DEMO_LIFETIME_MS + 1000);

describe("the demo", () => {
  it("gives each visitor a filled workspace that no other visitor can open", async () => {
    const one = await openDemo();
    const two = await openDemo();
    expect(one.workspaceId).not.toBe(two.workspaceId);
    const list = await call(app, one, "GET", `/api/workspaces/${one.workspaceId}/charts`);
    const { charts } = list.json<{ charts: { id: string; type: string }[] }>();
    expect(charts.map((chart) => chart.type).sort()).toEqual([
      "bar",
      "heatmap",
      "line",
      "line",
      "scatter",
    ]);
    for (const { id } of charts) {
      expect((await call(app, one, "GET", `/api/charts/${id}`)).statusCode).toBe(200);
      expect((await call(app, two, "GET", `/api/charts/${id}`)).statusCode).toBe(404);
    }
    const me = await call(app, one, "GET", "/api/auth/me");
    const { user } = me.json<{ user: { guestExpiresAt: string } }>();
    const left = new Date(user.guestExpiresAt).getTime() - Date.now();
    expect(left).toBeGreaterThan(DEMO_LIFETIME_MS - 60_000);
    expect(left).toBeLessThanOrEqual(DEMO_LIFETIME_MS);
  });

  it("lets the guest edit, and nobody sign in as the guest or the guide", async () => {
    const guest = await openDemo();
    const chart = await call(app, guest, "GET", `/api/charts/${guest.chartId}`);
    expect(chart.json()).toMatchObject({ level: "manage" });
    const users = await db.user.findMany({ where: { email: { endsWith: "@demo.invalid" } } });
    expect(users.length).toBeGreaterThan(1);
    for (const { email } of users.slice(0, 3)) {
      const login = await call(app, null, "POST", "/api/auth/login", {
        email,
        password: "a long enough password",
      });
      expect(login.statusCode).toBe(401);
    }
  });

  it("does not replace a session, and refuses unexpected input", async () => {
    const person = await register(app, "demo");
    expect((await call(app, person, "POST", "/api/demo", {})).statusCode).toBe(409);
    expect((await call(app, null, "POST", "/api/demo", { name: "x" })).statusCode).toBe(400);
  });

  it("stops at the limit per address and at the limit of guests", async () => {
    await db.user.createMany({
      data: Array.from({ length: DEMO_MAX_GUESTS }, (_, index) => ({
        email: `full-${index}@demo.invalid`,
        displayName: "Guest",
        passwordHash: "x",
        guestExpiresAt: later(),
      })),
    });
    const answers: number[] = [];
    for (let i = 0; i <= DEMO_RATE_LIMIT.max; i += 1) {
      answers.push((await call(app, null, "POST", "/api/demo", {})).statusCode);
    }
    expect(answers).toEqual([...Array<number>(DEMO_RATE_LIMIT.max).fill(503), 429]);
    await db.user.deleteMany({ where: { email: { startsWith: "full-" } } });
  });

  it("deletes an expired guest with everything they made, and closes it for whoever is there", async () => {
    const guest = await openDemo();
    const account = await register(app, "stays");
    await db.membership.create({
      data: { workspaceId: guest.workspaceId, userId: account.id, role: "editor" },
    });
    const socket = await openSocket(url, { session: account.session });
    expect(await socket.emitWithAck("chart:join", { chartId: guest.chartId })).toMatchObject({
      ok: true,
    });
    const closed = new Promise((done) => socket.once("access:changed", done));

    expect(await deleteExpiredGuests(app, db)).toBe(0);
    expect(await deleteExpiredGuests(app, db, later())).toBeGreaterThanOrEqual(1);

    expect(await closed).toMatchObject({ chartId: guest.chartId, level: "none" });
    socket.close();
    const where = { workspaceId: guest.workspaceId };
    expect(await db.user.count({ where: { id: guest.id } })).toBe(0);
    expect(await db.workspace.count({ where: { id: guest.workspaceId } })).toBe(0);
    expect(await db.dataset.count({ where })).toBe(0);
    expect(await db.annotation.count({ where })).toBe(0);
    expect((await call(app, guest, "GET", "/api/auth/me")).statusCode).toBe(401);
    expect(await db.user.count({ where: { id: account.id } })).toBe(1);
  });

  it("keeps what a guest wrote in someone else's workspace", async () => {
    const guest = await openDemo();
    const host = await register(app, "host");
    const made = await call(app, host, "POST", "/api/workspaces", { name: "Host" });
    const { workspace } = made.json<{ workspace: { id: string } }>();
    await db.membership.create({
      data: { workspaceId: workspace.id, userId: guest.id, role: "viewer" },
    });
    await db.chatMessage.create({
      data: {
        workspaceId: workspace.id,
        seq: 1,
        clientMsgId: guest.id,
        authorId: guest.id,
        body: "Hello",
      },
    });
    await deleteExpiredGuests(app, db, later());
    expect(await db.workspace.count({ where: { id: guest.workspaceId } })).toBe(0);
    expect(await db.chatMessage.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect(await db.membership.count({ where: { userId: guest.id } })).toBe(0);
    expect((await call(app, guest, "GET", "/api/auth/me")).statusCode).toBe(401);
  });
});
