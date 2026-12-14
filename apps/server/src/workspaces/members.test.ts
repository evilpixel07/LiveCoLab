import { randomUUID } from "node:crypto";
import type { OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { chartRoom } from "../socket/chart-room.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// Changing a member's role and removing a member (AC-AUTH-04-3), with the live cut-off of their
// open charts after the change commits (AC-AUTH-06-2, AC-AUTH-06-3, PRD D21).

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

/** AC-AUTH-06-2 (PROPOSAL): a cut-off takes effect within 2 seconds. */
const CUTOFF_LIMIT_MS = 2000;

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

function call(
  account: Account,
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  payload?: object,
) {
  return injectWithCsrf(app, {
    method,
    url: path,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

/** A workspace with an admin, an editor, and a viewer, and one chart. */
async function team() {
  const admin = await register("admin");
  const editor = await register("editor");
  const viewer = await register("viewer");
  const created = await call(admin, "POST", "/api/workspaces", { name: "Members team" });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
  const chart = await call(admin, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
  });
  const chartId = chart.json<{ chart: { id: string } }>().chart.id;
  const member = (account: Account) => `/api/workspaces/${workspaceId}/members/${account.id}`;
  return { admin, editor, viewer, workspaceId, chartId, member };
}

async function storedRole(workspaceId: string, userId: string) {
  const membership = await db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
  });
  return membership?.role ?? null;
}

async function joined(account: Account, chartId: string) {
  const socket = await openSocket(url, { session: account.session });
  opened.push(socket);
  const ack = (await socket.emitWithAck("chart:join", { chartId })) as { level?: string };
  return { socket, level: ack.level };
}

function nextAccessChange(socket: Socket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`no access:changed within ${CUTOFF_LIMIT_MS} ms`));
    }, CUTOFF_LIMIT_MS);
    socket.once("access:changed", (payload: unknown) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function retitle(socket: Socket, chartId: string, title: string): Promise<OpSubmitAck> {
  return socket.emitWithAck("op:submit", {
    opId: randomUUID(),
    chartId,
    scope: "chart",
    baseRevision: 0,
    kind: "setField",
    target: "title",
    value: title,
  }) as Promise<OpSubmitAck>;
}

describe("changing a role", () => {
  it("saves the new role and returns the member", async () => {
    const { admin, viewer, workspaceId, member } = await team();
    const response = await call(admin, "PATCH", member(viewer), { role: "editor" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      member: { userId: viewer.id, displayName: "viewer tester", role: "editor" },
    });
    expect(await storedRole(workspaceId, viewer.id)).toBe("editor");
  });

  it("never leaves a workspace without an admin, but lets an admin step down when another exists", async () => {
    const { admin, editor, workspaceId, member } = await team();
    const alone = await call(admin, "PATCH", member(admin), { role: "editor" });
    expect(alone.statusCode).toBe(409);
    expect(alone.json()).toMatchObject({ error: "last_admin" });
    expect(await storedRole(workspaceId, admin.id)).toBe("admin");

    expect((await call(admin, "PATCH", member(editor), { role: "admin" })).statusCode).toBe(200);
    expect((await call(admin, "PATCH", member(admin), { role: "viewer" })).statusCode).toBe(200);
    expect(await storedRole(workspaceId, admin.id)).toBe("viewer");
    // The former admin is now refused.
    expect((await call(admin, "PATCH", member(editor), { role: "viewer" })).statusCode).toBe(403);
  });

  it("refuses bad roles, unknown members, and non-admins", async () => {
    const { admin, editor, viewer, workspaceId, member } = await team();
    const bad = await call(admin, "PATCH", member(viewer), { role: "owner" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({
      error: "invalid_input",
      fields: { role: "Choose viewer, editor, or admin." },
    });
    const stranger = await register("stranger");
    for (const path of [
      member(stranger),
      `/api/workspaces/${workspaceId}/members/${randomUUID()}`,
      `/api/workspaces/${workspaceId}/members/nope`,
    ]) {
      expect((await call(admin, "PATCH", path, { role: "viewer" })).statusCode, path).toBe(404);
    }
    for (const caller of [editor, viewer]) {
      expect((await call(caller, "PATCH", member(viewer), { role: "admin" })).statusCode).toBe(403);
      expect((await call(caller, "DELETE", member(viewer))).statusCode).toBe(403);
    }
    expect(await storedRole(workspaceId, viewer.id)).toBe("viewer");
  });
});

describe("removing a member", () => {
  it("deletes the membership and the member's overrides in the workspace", async () => {
    const { admin, viewer, workspaceId, chartId, member } = await team();
    const access = await injectWithCsrf(app, {
      method: "PUT",
      url: `/api/charts/${chartId}/access`,
      payload: { restricted: false, overrides: [{ userId: viewer.id, level: "edit" }] },
      cookies: { [SESSION_COOKIE]: admin.session },
    });
    expect(access.statusCode).toBe(200);
    const response = await call(admin, "DELETE", member(viewer));
    expect(response.statusCode).toBe(204);
    expect(await storedRole(workspaceId, viewer.id)).toBeNull();
    expect(await db.chartAccess.count({ where: { userId: viewer.id } })).toBe(0);
    expect((await call(admin, "DELETE", member(viewer))).statusCode).toBe(404);
  });

  it("refuses to remove the last admin", async () => {
    const { admin, workspaceId, member } = await team();
    expect((await call(admin, "DELETE", member(admin))).statusCode).toBe(409);
    expect(await storedRole(workspaceId, admin.id)).toBe("admin");
  });
});

describe("live cut-off after a member change commits", () => {
  it("tells a downgraded editor they can only view, keeps them subscribed, and refuses their edits", async () => {
    const { admin, editor, chartId, member } = await team();
    const client = await joined(editor, chartId);
    expect(client.level).toBe("edit");
    const change = nextAccessChange(client.socket);
    expect((await call(admin, "PATCH", member(editor), { role: "viewer" })).statusCode).toBe(200);
    expect(await change).toEqual({ chartId, level: "view" });
    const room = await app.io.in(chartRoom(chartId)).fetchSockets();
    expect(room.map((socket) => socket.id)).toContain(client.socket.id);
    expect(await retitle(client.socket, chartId, "Still editing?")).toMatchObject({
      ok: false,
      code: "forbidden",
    });

    // Promoted again: told at once, and edits go through.
    const back = nextAccessChange(client.socket);
    expect((await call(admin, "PATCH", member(editor), { role: "editor" })).statusCode).toBe(200);
    expect(await back).toEqual({ chartId, level: "edit" });
    expect((await retitle(client.socket, chartId, "Editing again")).ok).toBe(true);
  });

  it("closes a removed member's open chart and takes them out of its room", async () => {
    const { admin, viewer, chartId, member } = await team();
    const client = await joined(viewer, chartId);
    const change = nextAccessChange(client.socket);
    expect((await call(admin, "DELETE", member(viewer))).statusCode).toBe(204);
    expect(await change).toEqual({ chartId, level: "none" });
    const room = await app.io.in(chartRoom(chartId)).fetchSockets();
    expect(room.map((socket) => socket.id)).not.toContain(client.socket.id);
    expect(client.socket.connected).toBe(true);
  });
});
