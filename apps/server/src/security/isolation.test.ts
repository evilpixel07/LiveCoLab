import type { RouteOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { guardActionOf } from "../permissions/declare.js";
import { SOCKET_EVENT_ACCESS } from "../socket/events.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import {
  buildWorld,
  call,
  eventPayloads,
  stored,
  urlIn,
  type Method,
  type World,
} from "../test/world.js";

// Two workspaces with every kind of resource (V-SEC-01-1, V-SEC-09-1): the admin of one can
// neither see nor change anything of the other, by any route or event the server has. The routes
// and events come from the server itself, so a new one is covered without being added here.

const db = createDb(process.env.DATABASE_URL ?? "");
const guarded: { method: Method; url: string }[] = [];
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  onRoute: ({ method, url, preHandler }: RouteOptions) => {
    if (guardActionOf(preHandler) === undefined) return;
    for (const one of [method].flat()) {
      if (one !== "HEAD") guarded.push({ method: one as Method, url });
    }
  },
});
const url = await listen(app);
let mine: World;
let theirs: World;

beforeAll(async () => {
  mine = await buildWorld(app, db, "mine");
  theirs = await buildWorld(app, db, "theirs");
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("another workspace's resources", () => {
  it("are 404 on every guarded route, and stay as they are", async () => {
    expect(guarded.length).toBeGreaterThan(35);
    const before = await stored(db, theirs);
    for (const { method, url: route } of guarded) {
      const response = await call(app, mine.admin, method, urlIn(theirs, route), {});
      expect(response.statusCode, `${method} ${route}`).toBe(404);
      expect(response.json(), `${method} ${route}`).toEqual({ error: "not_found" });
    }
    expect(await stored(db, theirs)).toEqual(before);
  });

  it("are 401 on every guarded route without a session", async () => {
    for (const { method, url: route } of guarded) {
      const response = await call(app, null, method, urlIn(theirs, route), {});
      expect(response.statusCode, `${method} ${route}`).toBe(401);
    }
  });

  it("are refused by every event, and stay as they are", async () => {
    const [socket, theirSocket] = await Promise.all([
      openSocket(url, { session: mine.admin.session }),
      openSocket(url, { session: theirs.admin.session }),
    ]);
    const send = (event: string, payload: unknown) =>
      new Promise<{ ok: boolean; code?: string }>((resolve) =>
        socket.emit(event, payload, resolve),
      );
    const seen: string[] = [];
    theirSocket.onAny((event: string) => seen.push(event));
    try {
      const payloads = eventPayloads(theirs);
      expect(Object.keys(payloads).sort()).toEqual(Object.keys(SOCKET_EVENT_ACCESS).sort());
      await theirSocket.emitWithAck("chart:join", payloads["chart:join"]);
      await theirSocket.emitWithAck("chat:join", payloads["chat:join"]);
      // On a chart of one's own, an operation still cannot name another workspace's dataset.
      await send("chart:join", { chartId: mine.chartId });
      const before = await stored(db, theirs);
      seen.length = 0;
      for (const [event, payload] of Object.entries(payloads)) {
        if (event === "presence:cursor") socket.emit(event, payload);
        // Leaving is about one's own subscription only.
        else if (event !== "chart:leave") {
          const ack = await send(event, payload);
          expect(ack.ok, event).toBe(false);
          expect(["not_found", "forbidden"], event).toContain(ack.code);
        }
      }
      const through = await send("op:submit", {
        ...payloads["op:submit"],
        chartId: mine.chartId,
      });
      expect(through.ok).toBe(false);
      expect(await stored(db, theirs)).toEqual(before);
      expect(seen).toEqual([]);
    } finally {
      socket.close();
      theirSocket.close();
    }
  });
});

describe("one's own resources", () => {
  it("are found by the same routes, so the 404s above are about the workspace", async () => {
    // Deletes last: a parent takes its children with it.
    const rank = ({ method }: { method: Method }) => (method === "DELETE" ? 1 : 0);
    const children = ["comments", "annotations"];
    const order = (route: { method: Method; url: string }) =>
      rank(route) * 10 + children.findIndex((name) => route.url.includes(`/${name}/`));
    for (const { method, url: route } of [...guarded].sort((a, b) => order(a) - order(b))) {
      // The sample dataset has no source, so there is nothing to refresh: that is a 404 too.
      if (route.includes("/api-sources/")) continue;
      const response = await call(app, mine.admin, method, urlIn(mine, route), {});
      expect([401, 403, 404], `${method} ${route}: ${response.body}`).not.toContain(
        response.statusCode,
      );
      expect(response.statusCode, `${method} ${route}: ${response.body}`).toBeLessThan(500);
    }
  });
});
