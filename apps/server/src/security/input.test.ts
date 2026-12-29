import { randomUUID } from "node:crypto";
import type { RouteOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { SOCKET_EVENT_ACCESS } from "../socket/events.js";
import { SESSION_COOKIE } from "../auth/session.js";
import {
  NO_AUTH_RATE_LIMITS,
  TEST_APP_ORIGIN,
  injectWithCsrf,
  multipartFile,
} from "../test/http.js";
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

// Hostile input to every route and event (V-SEC-08-1): refused as the sender's mistake, never a
// failure of the server's, and without a change to what is stored.

const db = createDb(process.env.DATABASE_URL ?? "");
const routes: { method: Method; url: string }[] = [];
const NO_LIMIT = { burst: 1_000_000, perSecond: 1_000_000 };
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  inviteRateLimit: { max: 1_000_000, timeWindowMs: 60_000 },
  sharedViewRateLimit: { max: 1_000_000, timeWindowMs: 60_000 },
  uploadLimit: NO_LIMIT,
  apiSourceCreateLimit: NO_LIMIT,
  shareLinkCreateLimit: NO_LIMIT,
  onRoute: ({ method, url }: RouteOptions) => {
    for (const one of [method].flat()) {
      if (one !== "HEAD") routes.push({ method: one as Method, url });
    }
  },
});
const url = await listen(app);
let world: World;

beforeAll(async () => {
  world = await buildWorld(app, db, "input");
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const HOSTILE_BODIES: [string, string][] = [
  ["null", "null"],
  ["a number", "7"],
  ["text", '"text"'],
  ["an array", "[]"],
  ["not JSON", '{"name":'],
  ["an unknown field", '{"unexpected":true}'],
  ["__proto__", '{"__proto__":{"role":"admin"}}'],
  ["constructor.prototype", '{"constructor":{"prototype":{"role":"admin"}}}'],
  [
    "wrong types",
    '{"name":[],"role":{},"type":1,"title":{},"label":[],"body":{},"status":9,"steps":"x","columns":3,"restricted":"yes","overrides":{},"anchor":[],"audience":[],"provider":{},"params":[],"email":1,"displayName":{},"password":[],"datasetId":{}}',
  ],
  ["2 MB", JSON.stringify({ name: "x".repeat(2 * 1024 * 1024) })],
];

/** Routes that use no body: any is the same as none, so sending one here would do the action. */
const NO_BODY = new Set([
  "POST /api/auth/logout",
  "POST /api/invites/:token/accept",
  "POST /api/api-sources/:datasetId/refresh",
  "POST /api/datasets/:id/duplicate",
]);

describe("a hostile body", () => {
  it("is refused by every route that reads one, and changes nothing", async () => {
    const writes = routes.filter(
      ({ method, url: path }) =>
        method !== "GET" && method !== "DELETE" && !NO_BODY.has(`${method} ${path}`),
    );
    expect(writes.length).toBeGreaterThan(15);
    const before = await stored(db, world);
    const wrong: string[] = [];
    for (const { method, url: path } of writes) {
      for (const [name, body] of HOSTILE_BODIES) {
        // A restore has nothing to say in its body, so none is fine.
        if (name === "null" && path.endsWith("/restore")) continue;
        const response = await call(app, world.admin, method, urlIn(world, path), body, {
          "content-type": "application/json",
        });
        if (response.statusCode < 400 || response.statusCode >= 500) {
          wrong.push(`${method} ${path}, ${name}: ${response.statusCode}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(await stored(db, world)).toEqual(before);
    expect(({} as { role?: string }).role).toBeUndefined();
  });

  it("is refused in the path and the query too", async () => {
    const before = await stored(db, world);
    const wrong: string[] = [];
    for (const { method, url: path } of routes.filter((route) => route.url.includes("/:"))) {
      for (const value of [
        "%00",
        "..%2F..%2Fetc",
        "%F0%9F%92%A5",
        "1'%20OR%20'1'='1",
        "__proto__",
      ]) {
        const response = await call(app, world.admin, method, path.replace(/:[A-Za-z]+/g, value));
        // An embed's page answers 200 only to say that the link is not available.
        if (response.statusCode < 400 || response.statusCode >= 500) {
          wrong.push(`${method} ${path}, ${value}: ${response.statusCode}`);
        }
      }
    }
    for (const { url: path } of routes.filter((route) => route.method === "GET")) {
      const queries = [
        "limit=-1&before=x&cursor=%00",
        `cursor=${Buffer.from(JSON.stringify(["\0", randomUUID()])).toString("base64url")}`,
        "limit[]=1&before[__proto__]=1",
        `before=${"9".repeat(400)}`,
      ];
      for (const query of queries) {
        const response = await call(app, world.admin, "GET", `${urlIn(world, path)}?${query}`);
        if (response.statusCode >= 500 && !path.startsWith("/embed")) {
          wrong.push(`GET ${path}?${query.slice(0, 40)}: ${response.statusCode}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(await stored(db, world)).toEqual(before);
  });
});

// PostgreSQL cannot store U+0000 in text, nor half of a surrogate pair in JSON.
const UNSAVABLE = ["nul \0 here", "half \ud83d here"];

describe("text the database cannot store", () => {
  it("is refused over HTTP as invalid, wherever text is accepted", async () => {
    const { workspaceId, chartId, datasetId, textColumnId, annotationId, commentId } = world;
    const step = { id: randomUUID() };
    const cases = (text: string): [Method, string, object][] => [
      [
        "POST",
        "/api/auth/register",
        {
          email: `nul-${randomUUID()}@example.com`,
          displayName: text,
          password: "a long enough password",
        },
      ],
      ["POST", "/api/auth/login", { email: `${text}@example.com`, password: "whatever it is" }],
      ["POST", "/api/workspaces", { name: text }],
      ["PATCH", `/api/workspaces/${workspaceId}`, { name: text }],
      ["POST", `/api/workspaces/${workspaceId}/charts`, { type: "bar", title: text }],
      ["POST", `/api/charts/${chartId}/versions`, { label: text }],
      [
        "POST",
        `/api/charts/${chartId}/share-links`,
        { type: "link", audience: "public", name: text },
      ],
      [
        "POST",
        `/api/charts/${chartId}/annotations`,
        { anchor: { kind: "point", rowId: world.rowId, seriesKey: text }, body: "x" },
      ],
      [
        "POST",
        `/api/charts/${chartId}/annotations`,
        {
          anchor: { kind: "category", columnId: textColumnId, value: text, seriesKey: "x" },
          body: "x",
        },
      ],
      [
        "POST",
        `/api/charts/${chartId}/annotations`,
        {
          anchor: { kind: "point", rowId: world.rowId, seriesKey: world.numberColumnId },
          body: text,
        },
      ],
      ["POST", `/api/annotations/${annotationId}/comments`, { body: text }],
      ["PATCH", `/api/comments/${commentId}`, { body: text }],
      [
        "PUT",
        `/api/datasets/${datasetId}/pipeline`,
        {
          expectedDatasetRevision: 1,
          steps: [
            {
              ...step,
              type: "filter",
              condition: { columnId: textColumnId, op: "contains", value: text },
            },
          ],
        },
      ],
      [
        "POST",
        `/api/uploads/${world.uploadId}/confirm`,
        { name: text, columns: [{ type: "string" }, { type: "number" }] },
      ],
    ];
    const before = await stored(db, world);
    const wrong: string[] = [];
    for (const text of UNSAVABLE) {
      for (const [method, path, payload] of cases(text)) {
        const response = await call(app, world.admin, method, path, payload);
        if (response.statusCode !== 400) {
          wrong.push(`${method} ${path}: ${response.statusCode} ${response.body.slice(0, 120)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(await stored(db, world)).toEqual(before);
  });

  it("is refused in an uploaded file, not stored", async () => {
    const files: [string, string][] = [
      ["nul.csv", "City,Size\nOs\0lo,1\n"],
      ["nul-name.csv", "Ci\0ty,Size\nOslo,1\n"],
      ["nul.json", JSON.stringify([{ City: "Os\0lo", Size: 1 }])],
      ["nul-key.json", JSON.stringify([{ "Ci\0ty": "Oslo", Size: 1 }])],
      ["half.json", '[{"City":"Os\\ud83dlo","Size":1}]'],
    ];
    const wrong: string[] = [];
    for (const [name, content] of files) {
      const upload = await injectWithCsrf(app, {
        method: "POST",
        url: `/api/workspaces/${world.workspaceId}/datasets/uploads`,
        cookies: { [SESSION_COOKIE]: world.admin.session },
        ...multipartFile(name, content),
      });
      if (upload.statusCode < 400 || upload.statusCode >= 500) {
        wrong.push(`${name}: ${upload.statusCode} ${upload.body.slice(0, 160)}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("a hostile socket payload", () => {
  it("is refused by every event, changes nothing, and leaves the socket working", async () => {
    const socket = await openSocket(url, { session: world.admin.session });
    const send = (event: string, ...args: unknown[]) =>
      new Promise<{ ok: boolean; code?: string } | "no answer">((resolve) => {
        const timer = setTimeout(() => resolve("no answer"), 1500);
        socket.emit(event, ...args, (ack: { ok: boolean }) => {
          clearTimeout(timer);
          resolve(ack);
        });
      });
    try {
      const good = eventPayloads(world);
      expect(Object.keys(good).sort()).toEqual(Object.keys(SOCKET_EVENT_ACCESS).sort());
      expect(await send("chart:join", good["chart:join"])).toMatchObject({ ok: true });
      expect(await send("chat:join", good["chat:join"])).toMatchObject({ ok: true });
      const before = await stored(db, world);
      const wrong: string[] = [];
      for (const [event, payload] of Object.entries(good)) {
        const hostile: unknown[] = [
          null,
          7,
          "text",
          [],
          {},
          { ...payload, unexpected: true },
          JSON.parse('{"__proto__":{"chartId":"x"}}'),
          Object.fromEntries(Object.keys(payload).map((key) => [key, { nested: [key] }])),
          Object.fromEntries(Object.keys(payload).map((key) => [key, "x\0"])),
        ];
        // No answer is asked for a cursor, and the server gives none.
        if (event === "presence:cursor") {
          for (const value of hostile) socket.emit(event, value);
          continue;
        }
        for (const [index, value] of hostile.entries()) {
          const ack = await send(event, value);
          // The rate limits may answer first; that is a refusal too.
          if (ack === "no answer" || ack.ok || ack.code === "unavailable") {
            wrong.push(`${event} #${index}: ${JSON.stringify(ack)}`);
          }
        }
        // An event without a payload, or whose answer is not a function.
        socket.emit(event);
        socket.emit(event, payload.chartId, "not a function");
      }
      expect(wrong).toEqual([]);
      expect(await stored(db, world)).toEqual(before);
      expect(await send("chart:join", good["chart:join"])).toMatchObject({ ok: true });
    } finally {
      socket.close();
    }
  });

  it("with text the database cannot store is refused as invalid", async () => {
    // Someone else, whose limits the events above have not used up.
    const world = await buildWorld(app, db, "text");
    const socket = await openSocket(url, { session: world.admin.session });
    const send = (event: string, payload: unknown) =>
      new Promise<unknown>((resolve) => socket.emit(event, payload, resolve));
    try {
      const good = eventPayloads(world);
      await send("chart:join", good["chart:join"]);
      const field = (target: string, value: unknown) => ({
        opId: randomUUID(),
        chartId: world.chartId,
        baseRevision: 0,
        kind: "setField",
        scope: "chart",
        target,
        value,
      });
      const cases = (text: string): [string, object][] => [
        ["op:submit", { ...good["op:submit"], value: text }],
        [
          "op:submit",
          {
            opId: randomUUID(),
            chartId: world.chartId,
            baseRevision: 0,
            kind: "insertRow",
            scope: "dataset",
            target: { datasetId: world.datasetId, rowId: randomUUID(), afterRowId: null },
            value: { [world.textColumnId]: text },
          },
        ],
        ["op:submit", field("title", text)],
        ["op:submit", field("axes.x.label", text)],
        [
          "op:submit",
          field("filters.shared", [{ columnId: world.textColumnId, op: "contains", value: text }]),
        ],
        ["annotation:create", { ...good["annotation:create"], body: text }],
        ["comment:create", { ...good["comment:create"], body: text }],
        ["comment:update", { ...good["comment:update"], body: text }],
        ["chat:send", { ...good["chat:send"], body: text }],
      ];
      const before = await stored(db, world);
      const wrong: string[] = [];
      for (const text of UNSAVABLE) {
        for (const [event, payload] of cases(text)) {
          const ack = (await send(event, payload)) as { ok: boolean; code?: string };
          if (ack.ok || ack.code !== "invalid") {
            wrong.push(`${event} ${JSON.stringify(payload).slice(0, 60)}: ${JSON.stringify(ack)}`);
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(await stored(db, world)).toEqual(before);
    } finally {
      socket.close();
    }
  });
});
