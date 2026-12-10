import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

interface Account {
  id: string;
  session: string;
}

/** Registers a user through the API and returns their ID and session token. */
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

function get(account: Account, url: string) {
  return app.inject({ method: "GET", url, cookies: { [SESSION_COOKIE]: account.session } });
}

function send(account: Account, method: "POST" | "PATCH", url: string, payload: object) {
  return injectWithCsrf(app, {
    method,
    url,
    payload,
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

async function createWorkspace(account: Account, name: string): Promise<string> {
  const response = await send(account, "POST", "/api/workspaces", { name });
  expect(response.statusCode).toBe(201);
  return response.json<{ workspace: { id: string } }>().workspace.id;
}

/** Adds a member directly; invites arrive with their own API. */
async function addMember(workspaceId: string, account: Account, role: "viewer" | "editor") {
  await db.membership.create({ data: { workspaceId, userId: account.id, role } });
}

describe("POST /api/workspaces", () => {
  it("creates the workspace and makes the creator its admin", async () => {
    const ada = await register("creator");
    const response = await send(ada, "POST", "/api/workspaces", { name: "  Sales team  " });
    expect(response.statusCode).toBe(201);
    const { workspace } = response.json<{ workspace: { id: string } }>();
    expect(workspace).toEqual({
      id: expect.any(String),
      name: "Sales team",
      role: "admin",
      createdAt: expect.any(String),
    });

    const stored = await db.membership.findMany({ where: { workspaceId: workspace.id } });
    expect(stored).toEqual([expect.objectContaining({ userId: ada.id, role: "admin" })]);
    expect(await db.workspace.findUnique({ where: { id: workspace.id } })).toEqual(
      expect.objectContaining({ name: "Sales team", createdById: ada.id }),
    );

    // The new workspace shows in the creator's list, their profile, and its overview.
    const list = await get(ada, "/api/workspaces");
    expect(list.json()).toEqual({ workspaces: [workspace] });
    const me = await get(ada, "/api/auth/me");
    expect(me.json<{ memberships: unknown }>().memberships).toEqual([
      { role: "admin", workspace: { id: workspace.id, name: "Sales team" } },
    ]);
    const overview = await get(ada, `/api/workspaces/${workspace.id}`);
    expect(overview.statusCode).toBe(200);
    expect(overview.json()).toEqual({ workspace });
  });

  it("rejects a blank, too long, or unexpected name with field errors", async () => {
    const ada = await register("invalid");
    const cases: [object, Record<string, string>][] = [
      [{ name: "   " }, { name: "Enter a workspace name." }],
      [{}, { name: "Enter a workspace name." }],
      [{ name: "x".repeat(81) }, { name: "Use a workspace name of at most 80 characters." }],
      [{ name: "Ok", createdBy: randomUUID() }, { _: "Unexpected fields." }],
    ];
    for (const [payload, fields] of cases) {
      const response = await send(ada, "POST", "/api/workspaces", payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.json()).toEqual({ error: "invalid_input", fields });
    }
    expect(await db.workspace.count({ where: { createdById: ada.id } })).toBe(0);
  });

  it("needs a session", async () => {
    const response = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/workspaces",
      payload: { name: "Nobody's" },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: "unauthenticated" });
    expect((await app.inject({ method: "GET", url: "/api/workspaces" })).statusCode).toBe(401);
  });
});

describe("workspace isolation", () => {
  it("answers 404 to non-members for read, rename, and the member list", async () => {
    const owner = await register("owner");
    const outsider = await register("outsider");
    const workspaceId = await createWorkspace(owner, "Private");

    for (const url of [
      `/api/workspaces/${workspaceId}`,
      `/api/workspaces/${workspaceId}/members`,
    ]) {
      const response = await get(outsider, url);
      expect(response.statusCode, url).toBe(404);
      expect(response.json()).toEqual({ error: "not_found" });
    }
    const rename = await send(outsider, "PATCH", `/api/workspaces/${workspaceId}`, {
      name: "Taken over",
    });
    expect(rename.statusCode).toBe(404);
    expect((await get(outsider, "/api/workspaces")).json()).toEqual({ workspaces: [] });

    // Unknown and malformed IDs look the same as a workspace the caller is not in.
    for (const id of [randomUUID(), "not-a-uuid"]) {
      expect((await get(owner, `/api/workspaces/${id}`)).statusCode).toBe(404);
    }
    expect((await db.workspace.findUnique({ where: { id: workspaceId } }))?.name).toBe("Private");
  });
});

describe("PATCH /api/workspaces/:id", () => {
  it("lets an admin rename the workspace", async () => {
    const admin = await register("admin");
    const workspaceId = await createWorkspace(admin, "Old name");
    const response = await send(admin, "PATCH", `/api/workspaces/${workspaceId}`, {
      name: "New name",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      workspace: {
        id: workspaceId,
        name: "New name",
        role: "admin",
        createdAt: expect.any(String),
      },
    });
    expect((await db.workspace.findUnique({ where: { id: workspaceId } }))?.name).toBe("New name");
  });

  it("refuses editors and viewers with 403 and keeps the name", async () => {
    const admin = await register("admin");
    const editor = await register("editor");
    const viewer = await register("viewer");
    const workspaceId = await createWorkspace(admin, "Kept");
    await addMember(workspaceId, editor, "editor");
    await addMember(workspaceId, viewer, "viewer");

    for (const member of [editor, viewer]) {
      const response = await send(member, "PATCH", `/api/workspaces/${workspaceId}`, {
        name: "Renamed",
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "forbidden" });
    }
    expect((await db.workspace.findUnique({ where: { id: workspaceId } }))?.name).toBe("Kept");
  });

  it("validates the new name", async () => {
    const admin = await register("admin");
    const workspaceId = await createWorkspace(admin, "Valid");
    const response = await send(admin, "PATCH", `/api/workspaces/${workspaceId}`, { name: "" });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: "invalid_input",
      fields: { name: "Enter a workspace name." },
    });
  });
});

describe("GET /api/workspaces/:id/members", () => {
  it("lists every member with their role for any member", async () => {
    const admin = await register("admin");
    const viewer = await register("viewer");
    const workspaceId = await createWorkspace(admin, "Team");
    await addMember(workspaceId, viewer, "viewer");

    const response = await get(viewer, `/api/workspaces/${workspaceId}/members`);
    expect(response.statusCode).toBe(200);
    const { members } = response.json<{ members: { userId: string; role: string }[] }>();
    expect(members.map(({ userId, role }) => ({ userId, role }))).toEqual([
      { userId: admin.id, role: "admin" },
      { userId: viewer.id, role: "viewer" },
    ]);
    expect(members[0]).toEqual({
      userId: admin.id,
      email: expect.stringMatching(/^admin-.+@example\.com$/),
      displayName: "admin tester",
      role: "admin",
      joinedAt: expect.any(String),
    });
  });
});
