import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, cookieValue, injectWithCsrf } from "../test/http.js";
import { hashInviteToken } from "./routes.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const NO_INVITE_LIMIT = { max: 1_000_000, timeWindowMs: 60_000 };
const app = await buildApp({
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  inviteRateLimit: NO_INVITE_LIMIT,
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const INVALID = { error: "invite_invalid", message: "This invite is no longer valid." };

interface Account {
  id: string;
  session: string;
}

async function register(target: typeof app, label: string): Promise<Account> {
  const response = await injectWithCsrf(target, {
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

function get(account: Account, url: string, target = app) {
  return target.inject({ method: "GET", url, cookies: { [SESSION_COOKIE]: account.session } });
}

function send(
  account: Account,
  method: "POST" | "DELETE",
  url: string,
  payload?: object,
  target = app,
) {
  return injectWithCsrf(target, {
    method,
    url,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

async function createWorkspace(admin: Account, name: string): Promise<string> {
  const response = await send(admin, "POST", "/api/workspaces", { name });
  expect(response.statusCode).toBe(201);
  return response.json<{ workspace: { id: string } }>().workspace.id;
}

async function createInvite(
  admin: Account,
  workspaceId: string,
  role: string,
): Promise<{ id: string; token: string }> {
  const response = await send(admin, "POST", `/api/workspaces/${workspaceId}/invites`, { role });
  expect(response.statusCode).toBe(201);
  const body = response.json<{ invite: { id: string }; token: string }>();
  return { id: body.invite.id, token: body.token };
}

function membershipOf(workspaceId: string, account: Account) {
  return db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId: account.id } },
    select: { role: true },
  });
}

describe("POST /api/workspaces/:id/invites", () => {
  it("returns the token once and stores only its SHA-256 hash with a 7-day expiry", async () => {
    const admin = await register(app, "admin");
    const workspaceId = await createWorkspace(admin, "Hashing");
    const before = Date.now();

    const response = await send(admin, "POST", `/api/workspaces/${workspaceId}/invites`, {
      role: "editor",
    });

    expect(response.statusCode).toBe(201);
    const body = response.json<{ invite: { id: string; expiresAt: string }; token: string }>();
    expect(body).toEqual({
      invite: {
        id: expect.any(String),
        role: "editor",
        status: "active",
        createdAt: expect.any(String),
        expiresAt: expect.any(String),
      },
      token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    const stored = await db.invite.findUniqueOrThrow({ where: { id: body.invite.id } });
    expect(stored.tokenHash).toBe(hashInviteToken(body.token));
    expect(stored.tokenHash).not.toContain(body.token);
    // No column of the row holds the raw token.
    expect(JSON.stringify(stored)).not.toContain(body.token);
    expect(stored).toEqual(
      expect.objectContaining({
        workspaceId,
        role: "editor",
        createdById: admin.id,
        usedAt: null,
        usedById: null,
        revokedAt: null,
      }),
    );
    const ttl = stored.expiresAt.getTime() - stored.createdAt.getTime();
    expect(ttl).toBe(7 * 24 * 60 * 60 * 1000);
    expect(stored.createdAt.getTime()).toBeGreaterThanOrEqual(before);

    // The list shows the invite without its token.
    const list = await get(admin, `/api/workspaces/${workspaceId}/invites`);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ invites: [body.invite] });
    expect(list.body).not.toContain(body.token);
  });

  it("refuses editors and viewers with 403 and non-members with 404, creating nothing", async () => {
    const admin = await register(app, "admin");
    const editor = await register(app, "editor");
    const viewer = await register(app, "viewer");
    const outsider = await register(app, "outsider");
    const workspaceId = await createWorkspace(admin, "Guarded");
    await db.membership.createMany({
      data: [
        { workspaceId, userId: editor.id, role: "editor" },
        { workspaceId, userId: viewer.id, role: "viewer" },
      ],
    });

    for (const member of [editor, viewer]) {
      const create = await send(member, "POST", `/api/workspaces/${workspaceId}/invites`, {
        role: "viewer",
      });
      expect(create.statusCode).toBe(403);
      expect(create.json()).toEqual({ error: "forbidden" });
      expect((await get(member, `/api/workspaces/${workspaceId}/invites`)).statusCode).toBe(403);
    }
    const create = await send(outsider, "POST", `/api/workspaces/${workspaceId}/invites`, {
      role: "admin",
    });
    expect(create.statusCode).toBe(404);
    expect((await get(outsider, `/api/workspaces/${workspaceId}/invites`)).statusCode).toBe(404);
    expect(await db.invite.count({ where: { workspaceId } })).toBe(0);
  });

  it("rejects an unknown role or unexpected fields", async () => {
    const admin = await register(app, "admin");
    const workspaceId = await createWorkspace(admin, "Validated");
    const cases: [object, Record<string, string>][] = [
      [{ role: "owner" }, { role: "Choose viewer, editor, or admin." }],
      [{}, { role: "Choose viewer, editor, or admin." }],
      [{ role: "viewer", expiresAt: "2999-01-01" }, { _: "Unexpected fields." }],
    ];
    for (const [payload, fields] of cases) {
      const response = await send(admin, "POST", `/api/workspaces/${workspaceId}/invites`, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.json()).toEqual({ error: "invalid_input", fields });
    }
    expect(await db.invite.count({ where: { workspaceId } })).toBe(0);
  });
});

describe("GET /api/invites/:token and accept", () => {
  it("shows a valid invite and accepting it creates the membership with its role", async () => {
    const admin = await register(app, "admin");
    const guest = await register(app, "guest");
    const workspaceId = await createWorkspace(admin, "Sales team");
    const invite = await createInvite(admin, workspaceId, "editor");

    const preview = await get(guest, `/api/invites/${invite.token}`);
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toEqual({
      invite: { workspaceId, workspaceName: "Sales team", role: "editor", memberRole: null },
    });
    expect(await membershipOf(workspaceId, guest)).toBeNull();

    const accepted = await send(guest, "POST", `/api/invites/${invite.token}/accept`);
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json()).toEqual({
      workspace: { id: workspaceId, name: "Sales team", role: "editor" },
      alreadyMember: false,
    });
    expect(await membershipOf(workspaceId, guest)).toEqual({ role: "editor" });
    const stored = await db.invite.findUniqueOrThrow({ where: { id: invite.id } });
    expect(stored.usedById).toBe(guest.id);
    expect(stored.usedAt).not.toBeNull();
    // The workspace is now in the guest's list.
    const list = await get(guest, "/api/workspaces");
    expect(list.json<{ workspaces: { id: string }[] }>().workspaces.map((w) => w.id)).toEqual([
      workspaceId,
    ]);
  });

  it("treats an expired invite as no longer valid and creates no membership", async () => {
    const admin = await register(app, "admin");
    const guest = await register(app, "guest");
    const workspaceId = await createWorkspace(admin, "Expired");
    const invite = await createInvite(admin, workspaceId, "viewer");
    await db.invite.update({
      where: { id: invite.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const preview = await get(guest, `/api/invites/${invite.token}`);
    expect(preview.statusCode).toBe(404);
    expect(preview.json()).toEqual(INVALID);
    const accepted = await send(guest, "POST", `/api/invites/${invite.token}/accept`);
    expect(accepted.statusCode).toBe(404);
    expect(accepted.json()).toEqual(INVALID);
    expect(await membershipOf(workspaceId, guest)).toBeNull();
    const list = await get(admin, `/api/workspaces/${workspaceId}/invites`);
    expect(list.json<{ invites: { status: string }[] }>().invites[0]?.status).toBe("expired");
  });

  it("treats a used invite as no longer valid for the next user", async () => {
    const admin = await register(app, "admin");
    const first = await register(app, "first");
    const second = await register(app, "second");
    const workspaceId = await createWorkspace(admin, "Used");
    const invite = await createInvite(admin, workspaceId, "editor");
    expect((await send(first, "POST", `/api/invites/${invite.token}/accept`)).statusCode).toBe(201);

    const preview = await get(second, `/api/invites/${invite.token}`);
    expect(preview.statusCode).toBe(404);
    expect(preview.json()).toEqual(INVALID);
    const accepted = await send(second, "POST", `/api/invites/${invite.token}/accept`);
    expect(accepted.statusCode).toBe(404);
    expect(accepted.json()).toEqual(INVALID);
    expect(await membershipOf(workspaceId, second)).toBeNull();
    expect((await db.invite.findUniqueOrThrow({ where: { id: invite.id } })).usedById).toBe(
      first.id,
    );
  });

  it("lets only one of two concurrent accepts use an invite", async () => {
    const admin = await register(app, "admin");
    const first = await register(app, "first");
    const second = await register(app, "second");
    const workspaceId = await createWorkspace(admin, "Race");
    const invite = await createInvite(admin, workspaceId, "viewer");

    const statuses = await Promise.all(
      [first, second].map(
        async (guest) =>
          (await send(guest, "POST", `/api/invites/${invite.token}/accept`)).statusCode,
      ),
    );

    expect([...statuses].sort()).toEqual([201, 404]);
    expect(await db.membership.count({ where: { workspaceId, role: "viewer" } })).toBe(1);
  });

  it("treats a revoked invite as no longer valid and creates no membership", async () => {
    const admin = await register(app, "admin");
    const guest = await register(app, "guest");
    const workspaceId = await createWorkspace(admin, "Revoked");
    const invite = await createInvite(admin, workspaceId, "editor");

    const revoke = await send(admin, "DELETE", `/api/invites/${invite.id}`);
    expect(revoke.statusCode).toBe(204);
    expect(
      (await db.invite.findUniqueOrThrow({ where: { id: invite.id } })).revokedAt,
    ).not.toBeNull();

    const preview = await get(guest, `/api/invites/${invite.token}`);
    expect(preview.statusCode).toBe(404);
    expect(preview.json()).toEqual(INVALID);
    const accepted = await send(guest, "POST", `/api/invites/${invite.token}/accept`);
    expect(accepted.statusCode).toBe(404);
    expect(accepted.json()).toEqual(INVALID);
    expect(await membershipOf(workspaceId, guest)).toBeNull();
    const list = await get(admin, `/api/workspaces/${workspaceId}/invites`);
    expect(list.json<{ invites: { status: string }[] }>().invites[0]?.status).toBe("revoked");
  });

  it("answers unknown and malformed tokens the same way", async () => {
    const guest = await register(app, "guest");
    for (const token of [randomBytes(32).toString("base64url"), "short", "x".repeat(60)]) {
      const preview = await get(guest, `/api/invites/${token}`);
      expect(preview.statusCode, token).toBe(404);
      expect(preview.json()).toEqual(INVALID);
      const accepted = await send(guest, "POST", `/api/invites/${token}/accept`);
      expect(accepted.statusCode, token).toBe(404);
    }
  });

  it("keeps an existing member's role and leaves the invite unused", async () => {
    const admin = await register(app, "admin");
    const viewer = await register(app, "viewer");
    const workspaceId = await createWorkspace(admin, "Members");
    await db.membership.create({ data: { workspaceId, userId: viewer.id, role: "viewer" } });
    const invite = await createInvite(admin, workspaceId, "admin");

    const preview = await get(viewer, `/api/invites/${invite.token}`);
    expect(preview.json()).toEqual({
      invite: { workspaceId, workspaceName: "Members", role: "admin", memberRole: "viewer" },
    });
    const accepted = await send(viewer, "POST", `/api/invites/${invite.token}/accept`);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({
      workspace: { id: workspaceId, name: "Members", role: "viewer" },
      alreadyMember: true,
    });
    expect(await db.membership.count({ where: { workspaceId, userId: viewer.id } })).toBe(1);
    expect(await membershipOf(workspaceId, viewer)).toEqual({ role: "viewer" });
    const stored = await db.invite.findUniqueOrThrow({ where: { id: invite.id } });
    expect(stored.usedAt).toBeNull();
    // The admin who created the invite opening it is a member too.
    const own = await send(admin, "POST", `/api/invites/${invite.token}/accept`);
    expect(own.json<{ workspace: { role: string } }>().workspace.role).toBe("admin");
  });

  it("needs a session and rejects an accept body with fields", async () => {
    const admin = await register(app, "admin");
    const workspaceId = await createWorkspace(admin, "Signed in only");
    const invite = await createInvite(admin, workspaceId, "editor");

    const preview = await app.inject({ method: "GET", url: `/api/invites/${invite.token}` });
    expect(preview.statusCode).toBe(401);
    expect(preview.json()).toEqual({ error: "unauthenticated" });
    const accepted = await injectWithCsrf(app, {
      method: "POST",
      url: `/api/invites/${invite.token}/accept`,
    });
    expect(accepted.statusCode).toBe(401);

    const guest = await register(app, "guest");
    const withBody = await send(guest, "POST", `/api/invites/${invite.token}/accept`, {
      role: "admin",
    });
    expect(withBody.statusCode).toBe(400);
    expect(await membershipOf(workspaceId, guest)).toBeNull();
  });
});

describe("DELETE /api/invites/:inviteId", () => {
  it("lets only the invite's workspace admins revoke it", async () => {
    const admin = await register(app, "admin");
    const editor = await register(app, "editor");
    const otherAdmin = await register(app, "other-admin");
    const workspaceId = await createWorkspace(admin, "Revoking");
    await createWorkspace(otherAdmin, "Elsewhere");
    await db.membership.create({ data: { workspaceId, userId: editor.id, role: "editor" } });
    const invite = await createInvite(admin, workspaceId, "viewer");

    const byEditor = await send(editor, "DELETE", `/api/invites/${invite.id}`);
    expect(byEditor.statusCode).toBe(403);
    // An admin of another workspace cannot reach this workspace's invites.
    const byOutsider = await send(otherAdmin, "DELETE", `/api/invites/${invite.id}`);
    expect(byOutsider.statusCode).toBe(404);
    for (const id of [randomUUID(), "not-a-uuid"]) {
      expect((await send(admin, "DELETE", `/api/invites/${id}`)).statusCode).toBe(404);
    }
    expect((await db.invite.findUniqueOrThrow({ where: { id: invite.id } })).revokedAt).toBeNull();
  });
});

describe("invite rate limit", () => {
  it("limits invite lookups per IP with 429", async () => {
    const limited = await buildApp({
      db,
      authRateLimits: NO_AUTH_RATE_LIMITS,
      inviteRateLimit: { max: 3, timeWindowMs: 60_000 },
    });
    try {
      const guest = await register(limited, "limited");
      const token = randomBytes(32).toString("base64url");
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push((await get(guest, `/api/invites/${token}`, limited)).statusCode);
      }
      expect(statuses).toEqual([404, 404, 404, 429]);
    } finally {
      await limited.close();
    }
  });
});
