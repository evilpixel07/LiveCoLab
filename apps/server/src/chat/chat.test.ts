import { randomUUID } from "node:crypto";
import {
  CHAT_MESSAGE_MAX_LENGTH,
  type ChatClosedPayload,
  type ChatJoinAck,
  type ChatMessage,
  type ChatSendAck,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { userWindowLimit } from "./events.js";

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
  name: string;
  session: string;
}

async function register(name: string): Promise<Account> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `${randomUUID()}@example.com`,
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

// Fresh accounts for every test, so no test inherits another's rate limit.
let admin: Account;
let viewer: Account;
let outsider: Account;
let workspaceId: string;

beforeEach(async () => {
  [admin, viewer, outsider] = await Promise.all([
    register("Admin Ada"),
    register("Viewer Vi"),
    register("Outsider Otto"),
  ]);
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Chat" },
    cookies: { [SESSION_COOKIE]: admin.session },
  });
  workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.create({ data: { workspaceId, userId: viewer.id, role: "viewer" } });
});

interface Client {
  socket: Socket;
  messages: ChatMessage[];
  closed: ChatClosedPayload[];
}

async function connect(account: Account): Promise<Client> {
  const socket = await openSocket(url, { session: account.session });
  opened.push(socket);
  const client: Client = { socket, messages: [], closed: [] };
  socket.on("chat:message", (message: ChatMessage) => client.messages.push(message));
  socket.on("chat:closed", (payload: ChatClosedPayload) => client.closed.push(payload));
  return client;
}

const join = (client: Client, id = workspaceId) =>
  client.socket.emitWithAck("chat:join", { workspaceId: id }) as Promise<ChatJoinAck>;

const send = (client: Client, body: string, clientMsgId: string = randomUUID()) =>
  client.socket.emitWithAck("chat:send", {
    workspaceId,
    clientMsgId,
    body,
  }) as Promise<ChatSendAck>;

async function joined(account: Account): Promise<Client> {
  const client = await connect(account);
  expect(await join(client)).toMatchObject({ ok: true });
  return client;
}

function history(account: Account | null, query = "", id = workspaceId) {
  return app.inject({
    method: "GET",
    url: `/api/workspaces/${id}/chat${query}`,
    ...(account !== null && { cookies: { [SESSION_COOKIE]: account.session } }),
  });
}

async function page(account: Account, query = ""): Promise<ChatMessage[]> {
  const response = await history(account, query);
  expect(response.statusCode).toBe(200);
  return response.json<{ messages: ChatMessage[] }>().messages;
}

async function seed(count: number) {
  await db.chatMessage.createMany({
    data: Array.from({ length: count }, (_, at) => ({
      workspaceId,
      seq: at + 1,
      clientMsgId: randomUUID(),
      authorId: admin.id,
      body: `Message ${at + 1}`,
    })),
  });
  await db.workspace.update({ where: { id: workspaceId }, data: { chatSeq: count } });
}

describe("sending", () => {
  it("saves a message and sends it to every member in the chat, a viewer's too", async () => {
    const [a, b] = await Promise.all([joined(admin), joined(viewer)]);
    const clientMsgId = randomUUID();
    const ack = await send(b, "  Hello\nthere  ", clientMsgId);
    const expected = {
      workspaceId,
      seq: 1,
      clientMsgId,
      authorId: viewer.id,
      name: "Viewer Vi",
      body: "Hello\nthere",
    };
    expect(ack).toMatchObject({ ok: true, message: expected });
    await expect.poll(() => a.messages).toHaveLength(1);
    expect(a.messages[0]).toMatchObject(expected);
    expect(b.messages).toEqual(a.messages);
    expect(await page(admin)).toEqual(a.messages);
  });

  it("saves a message sent twice once, and sends it to the others once", async () => {
    const [a, b] = await Promise.all([joined(admin), joined(viewer)]);
    const clientMsgId = randomUUID();
    const [first, again] = await Promise.all([
      send(a, "Once", clientMsgId),
      send(a, "Once", clientMsgId),
    ]);
    expect(first).toMatchObject({ ok: true });
    expect(again).toEqual(first);
    // The next message follows the first with no gap, so the repeat used no number.
    expect(await send(a, "Next")).toMatchObject({ ok: true, message: { seq: 2 } });
    await expect.poll(() => b.messages.map((m) => m.body)).toEqual(["Once", "Next"]);
    expect(await page(viewer)).toHaveLength(2);
  });

  it("numbers concurrent messages without gaps and delivers them in that order", async () => {
    const [a, b] = await Promise.all([joined(admin), joined(viewer)]);
    const own = ["a1", "a2", "a3", "a4", "a5"];
    const acks = await Promise.all([
      ...own.map((body) => send(a, body)),
      ...["b1", "b2", "b3", "b4", "b5"].map((body) => send(b, body)),
    ]);
    expect(acks.every((ack) => ack.ok)).toBe(true);
    await expect.poll(() => a.messages).toHaveLength(10);
    expect(a.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    // One person's messages keep the order they were sent in.
    expect(a.messages.filter((m) => m.authorId === admin.id).map((m) => m.body)).toEqual(own);
    expect(await page(admin)).toEqual(a.messages);
  });

  it("refuses an empty, too long, or malformed message and saves nothing", async () => {
    const a = await joined(admin);
    const long = "x".repeat(CHAT_MESSAGE_MAX_LENGTH);
    expect(await send(a, long)).toMatchObject({ ok: true });
    expect(await send(a, `${long}x`)).toEqual({ ok: false, code: "invalid" });
    expect(await send(a, "   ")).toEqual({ ok: false, code: "invalid" });
    expect(await send(a, "null \0 character")).toEqual({ ok: false, code: "invalid" });
    expect(await send(a, "bad id", "not-a-uuid")).toEqual({ ok: false, code: "invalid" });
    expect(await db.chatMessage.count({ where: { workspaceId } })).toBe(1);
  });

  it("limits a person to 5 messages in 10 seconds across their tabs, not others", async () => {
    const [one, two, other] = await Promise.all([joined(admin), joined(admin), joined(viewer)]);
    for (let at = 0; at < 5; at += 1) {
      expect(await send(at % 2 === 0 ? one : two, `m${at}`)).toMatchObject({ ok: true });
    }
    expect(await send(one, "sixth")).toEqual({ ok: false, code: "rate_limited" });
    expect(await send(two, "sixth")).toEqual({ ok: false, code: "rate_limited" });
    expect(await send(other, "mine")).toMatchObject({ ok: true });
    expect(await db.chatMessage.count({ where: { workspaceId } })).toBe(6);
  });
});

describe("userWindowLimit", () => {
  it("allows no more than the limit in any window, and again once the oldest is past it", () => {
    let time = 0;
    const allow = userWindowLimit({ max: 5, windowMs: 10_000 }, () => time);
    for (const at of [0, 1000, 2000, 3000, 4000]) {
      time = at;
      expect(allow("u")).toBe(true);
    }
    time = 9999;
    expect(allow("u")).toBe(false);
    expect(allow("other")).toBe(true);
    time = 10_000;
    expect(allow("u")).toBe(true);
    expect(allow("u")).toBe(false);
    time = 200_000;
    expect(allow("u")).toBe(true);
  });
});

describe("history", () => {
  it("pages from the newest message back, oldest first within a page", async () => {
    await seed(120);
    const newest = await page(viewer);
    expect(newest.map((m) => m.seq)).toEqual(Array.from({ length: 50 }, (_, at) => 71 + at));
    const older = await page(viewer, "?before=71&limit=100");
    expect(older.map((m) => m.seq)).toEqual(Array.from({ length: 70 }, (_, at) => 1 + at));
    expect(await page(viewer, "?before=1")).toEqual([]);
    const client = await connect(viewer);
    expect(await join(client)).toEqual({ ok: true, lastSeq: 120 });
  });

  it("refuses malformed paging", async () => {
    for (const query of ["?limit=0", "?limit=101", "?before=0", "?before=x", "?after=1"]) {
      expect((await history(admin, query)).statusCode, query).toBe(400);
    }
  });
});

describe("access", () => {
  it("denies a non-member and a signed-out caller, and tells them nothing", async () => {
    const [a, out] = await Promise.all([joined(admin), connect(outsider)]);
    expect(await join(out)).toEqual({ ok: false, code: "not_found" });
    expect(await join(out, randomUUID())).toEqual({ ok: false, code: "not_found" });
    expect(await send(out, "Let me in")).toEqual({ ok: false, code: "not_found" });
    expect((await history(outsider)).statusCode).toBe(404);
    expect((await history(outsider, "", randomUUID())).statusCode).toBe(404);
    expect((await history(null)).statusCode).toBe(401);
    expect(await send(a, "Members only")).toMatchObject({ ok: true, message: { seq: 1 } });
    await expect.poll(() => a.messages).toHaveLength(1);
    // A round trip on the outsider's socket: anything sent to it before has arrived by now.
    await join(out);
    expect(out.messages).toEqual([]);
  });

  it("keeps one workspace's messages out of another's", async () => {
    const other = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/workspaces",
      payload: { name: "Other" },
      cookies: { [SESSION_COOKIE]: outsider.session },
    });
    const otherId = other.json<{ workspace: { id: string } }>().workspace.id;
    const [a, out] = await Promise.all([joined(admin), connect(outsider)]);
    expect(await join(out, otherId)).toEqual({ ok: true, lastSeq: 0 });
    expect(await send(a, "Here")).toMatchObject({ ok: true });
    expect((await history(outsider, "", otherId)).json()).toEqual({ messages: [] });
    expect(out.messages).toEqual([]);
  });

  it("takes a removed member out of the chat at once", async () => {
    const [a, b] = await Promise.all([joined(admin), joined(viewer)]);
    const removed = await injectWithCsrf(app, {
      method: "DELETE",
      url: `/api/workspaces/${workspaceId}/members/${viewer.id}`,
      cookies: { [SESSION_COOKIE]: admin.session },
    });
    expect(removed.statusCode).toBe(204);
    await expect.poll(() => b.closed).toEqual([{ workspaceId }]);
    expect(await send(a, "After")).toMatchObject({ ok: true });
    expect(await send(b, "Still here?")).toEqual({ ok: false, code: "not_found" });
    expect(await join(b)).toEqual({ ok: false, code: "not_found" });
    expect(b.messages).toEqual([]);
    expect(a.closed).toEqual([]);
  });

  it("keeps a member whose role changed in the chat", async () => {
    const [a, b] = await Promise.all([joined(admin), joined(viewer)]);
    const changed = await injectWithCsrf(app, {
      method: "PATCH",
      url: `/api/workspaces/${workspaceId}/members/${viewer.id}`,
      payload: { role: "editor" },
      cookies: { [SESSION_COOKIE]: admin.session },
    });
    expect(changed.statusCode).toBe(200);
    expect(await send(a, "Welcome, editor")).toMatchObject({ ok: true });
    await expect.poll(() => b.messages).toHaveLength(1);
    expect(b.closed).toEqual([]);
  });
});
