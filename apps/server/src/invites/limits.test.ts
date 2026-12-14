import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { MAX_ACTIVE_INVITES } from "./routes.js";

// The active invite cap per workspace and the creation rate limit per admin (PRD D35).

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
// Three creations per admin, with no refill during the test.
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  inviteCreateLimit: { burst: 3, perSecond: 1e-6 },
});
// No practical creation limit, to reach the cap.
const unlimited = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  inviteCreateLimit: { burst: 1000, perSecond: 1000 },
});

afterAll(async () => {
  await Promise.all([app.close(), unlimited.close()]);
  await db.$disconnect();
});

async function adminOfNewWorkspace(server: typeof app) {
  const registered = await injectWithCsrf(server, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `admin-${randomUUID()}@example.com`,
      displayName: "Invite admin",
      password: "a long enough password",
    },
  });
  const session = cookieValue(registered, SESSION_COOKIE);
  const created = await injectWithCsrf(server, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Invites" },
    cookies: { [SESSION_COOKIE]: session },
  });
  const workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  const invite = () =>
    injectWithCsrf(server, {
      method: "POST",
      url: `/api/workspaces/${workspaceId}/invites`,
      payload: { role: "viewer" },
      cookies: { [SESSION_COOKIE]: session },
    });
  return { session, workspaceId, invite };
}

describe("invite creation", () => {
  it(`stops at ${MAX_ACTIVE_INVITES} active invites per workspace until one is revoked`, async () => {
    const { session, workspaceId, invite } = await adminOfNewWorkspace(unlimited);
    const ids: string[] = [];
    for (let n = 0; n < MAX_ACTIVE_INVITES; n += 1) {
      const response = await invite();
      expect(response.statusCode).toBe(201);
      ids.push(response.json<{ invite: { id: string } }>().invite.id);
    }
    const refused = await invite();
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({
      error: "too_many_invites",
      message: `This workspace has ${MAX_ACTIVE_INVITES} active invite links. Revoke one before creating another.`,
    });
    expect(await db.invite.count({ where: { workspaceId } })).toBe(MAX_ACTIVE_INVITES);

    const revoked = await injectWithCsrf(unlimited, {
      method: "DELETE",
      url: `/api/invites/${ids[0]}`,
      cookies: { [SESSION_COOKIE]: session },
    });
    expect(revoked.statusCode).toBe(204);
    expect((await invite()).statusCode).toBe(201);
  });

  it("is rate limited per admin, and one admin's limit does not hold back another", async () => {
    const first = await adminOfNewWorkspace(app);
    for (let n = 0; n < 3; n += 1) expect((await first.invite()).statusCode).toBe(201);
    const limited = await first.invite();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: "rate_limited" });
    expect(await db.invite.count({ where: { workspaceId: first.workspaceId } })).toBe(3);

    const second = await adminOfNewWorkspace(app);
    expect((await second.invite()).statusCode).toBe(201);
  });
});
