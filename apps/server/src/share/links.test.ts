import { createHash } from "node:crypto";
import {
  shareLinkCreatedResponseSchema,
  shareLinkListResponseSchema,
  shareTokenSchema,
} from "@livecolab/shared";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import type { WorkspaceRole } from "../generated/prisma/enums.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { uploadHelpers } from "../test/uploads.js";
import { INACTIVE_SHARE_LINK_LIST_LIMIT, MAX_ACTIVE_SHARE_LINKS } from "./routes.js";

// Share links and embeds: creating, listing, revoking, and expiry (V-COL-05-1, PRD D61).

const db = createDb(process.env.DATABASE_URL ?? "");
const options = { appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS };
const app = await buildApp({
  ...options,
  shareLinkCreateLimit: { burst: 1000, perSecond: 1000 },
});
const { register, workspace } = uploadHelpers(app, db);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const DAY_MS = 24 * 60 * 60 * 1000;
const PUBLIC = { type: "link", audience: "public" };

function call(
  session: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: object,
  server = app,
) {
  const cookies = { [SESSION_COOKIE]: session };
  if (method === "GET") return server.inject({ method, url, cookies });
  return injectWithCsrf(server, { method, url, cookies, ...(payload && { payload }) });
}

async function scene(label: string) {
  const owner = await workspace(label);
  const { session, workspaceId } = owner;
  const made = await call(session, "POST", `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    title: label,
  });
  const chartId = made.json<{ chart: { id: string } }>().chart.id;
  const path = `/api/charts/${chartId}/share-links`;
  const create = async (body: object = PUBLIC) => {
    const response = await call(session, "POST", path, body);
    expect(response.statusCode, response.body).toBe(201);
    return shareLinkCreatedResponseSchema.parse(response.json());
  };
  const list = async () =>
    shareLinkListResponseSchema.parse((await call(session, "GET", path)).json()).links;
  const revoke = (id: string) => call(session, "DELETE", `/api/share-links/${id}`);
  const member = async (role: WorkspaceRole) => {
    const user = await register(role);
    await db.membership.create({ data: { workspaceId, userId: user.userId, role } });
    return user;
  };
  return { ...owner, chartId, path, create, list, revoke, member };
}

describe("creating a share link", () => {
  it("returns the URL once and stores only the token's SHA-256 hash", async () => {
    const s = await scene("hash");
    const { link, url } = await s.create({ ...PUBLIC, name: "  Client review " });
    expect(link).toMatchObject({
      type: "link",
      audience: "public",
      name: "Client review",
      status: "active",
      expiresAt: null,
      revokedAt: null,
      createdBy: { id: s.userId, name: "hash tester" },
    });
    expect(url.startsWith(`${TEST_APP_ORIGIN}/s/`)).toBe(true);
    const token = shareTokenSchema.parse(url.split("/").at(-1));
    expect(Buffer.from(token, "base64url")).toHaveLength(32);

    const stored = await db.shareLink.findUniqueOrThrow({ where: { id: link.id } });
    const hash = createHash("sha256").update(token).digest("hex");
    expect(stored.tokenHash).toBe(hash);
    expect(JSON.stringify(stored)).not.toContain(token);
    const listed = await call(s.session, "GET", s.path);
    expect(listed.body).toContain(link.id);
    for (const secret of [token, hash]) expect(listed.body).not.toContain(secret);
    expect((await s.create()).url).not.toBe(url);
  });

  it("makes embeds, members links, and links that expire after the chosen days", async () => {
    const s = await scene("kinds");
    const embed = await s.create({
      type: "embed",
      audience: "public",
      allowedOrigins: ["https://a.example"],
    });
    expect(embed.url.startsWith(`${TEST_APP_ORIGIN}/embed/`)).toBe(true);
    const members = await s.create({ type: "link", audience: "members", name: " " });
    expect(members.link).toMatchObject({ audience: "members", name: null });
    for (const expiresInDays of [1, 7, 30]) {
      const { createdAt, expiresAt } = (await s.create({ ...PUBLIC, expiresInDays })).link;
      expect(Date.parse(expiresAt ?? "") - Date.parse(createdAt)).toBe(expiresInDays * DAY_MS);
    }
  });

  it("refuses anything else", async () => {
    const s = await scene("invalid");
    const bodies = [
      {},
      { type: "link" },
      { type: "page", audience: "public" },
      { type: "embed", audience: "members", allowedOrigins: ["https://a.example"] },
      { ...PUBLIC, expiresInDays: 2 },
      { ...PUBLIC, expiresAt: "2030-01-01T00:00:00Z" },
      { ...PUBLIC, name: "n".repeat(81) },
      { ...PUBLIC, chartId: s.chartId },
    ];
    for (const body of bodies) {
      const response = await call(s.session, "POST", s.path, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await s.list()).toEqual([]);
  });

  it("stops at the most active links a chart may have, also when made at once", async () => {
    const s = await scene("cap");
    const { link } = await s.create();
    for (let n = 2; n < MAX_ACTIVE_SHARE_LINKS; n += 1) await s.create();
    const together = await Promise.all(
      [1, 2, 3].map(() => call(s.session, "POST", s.path, PUBLIC)),
    );
    expect(together.map((response) => response.statusCode).sort()).toEqual([201, 409, 409]);
    expect(together.find((response) => response.statusCode === 409)?.json()).toEqual({
      error: "too_many_links",
      message: "This chart has 20 active links and embeds. Revoke one before creating another.",
    });
    await s.revoke(link.id);
    await s.create();
  });

  it("is rate limited per admin", async () => {
    const limited = await buildApp({
      ...options,
      shareLinkCreateLimit: { burst: 2, perSecond: 1e-6 },
    });
    const s = await scene("limited");
    const codes = [];
    for (let n = 0; n < 3; n += 1) {
      codes.push((await call(s.session, "POST", s.path, PUBLIC, limited)).statusCode);
    }
    await limited.close();
    expect(codes).toEqual([201, 201, 429]);
  });
});

describe("who may manage links", () => {
  it("is admins only, whatever a chart override says, and strangers learn nothing", async () => {
    const s = await scene("admins");
    const { link } = await s.create();
    const editor = await s.member("editor");
    const viewer = await s.member("viewer");
    await db.chartAccess.create({
      data: { chartId: s.chartId, userId: viewer.userId, level: "edit" },
    });
    const outsider = await workspace("outsider");
    const requests = [
      ["GET", s.path, undefined],
      ["POST", s.path, PUBLIC],
      ["PATCH", `/api/share-links/${link.id}`, { allowedOrigins: ["https://a.example"] }],
      ["DELETE", `/api/share-links/${link.id}`, undefined],
    ] as const;
    for (const [method, url, payload] of requests) {
      for (const user of [editor, viewer]) {
        expect((await call(user.session, method, url, payload)).statusCode).toBe(403);
      }
      expect((await call(outsider.session, method, url, payload)).statusCode).toBe(404);
      expect((await call("", method, url, payload)).statusCode).toBe(401);
    }
    expect(await s.list()).toEqual([link]);
    expect((await s.revoke("not-an-id")).statusCode).toBe(404);
  });

  it("keeps links working when their creator leaves or the chart is restricted", async () => {
    const s = await scene("leaves");
    const second = await s.member("admin");
    const made = await call(second.session, "POST", s.path, PUBLIC);
    const { link } = shareLinkCreatedResponseSchema.parse(made.json());
    await db.membership.deleteMany({ where: { userId: second.userId } });
    await db.chart.update({ where: { id: s.chartId }, data: { restricted: true } });
    expect(await s.list()).toEqual([link]);
    await db.user.delete({ where: { id: second.userId } });
    expect(await s.list()).toEqual([{ ...link, createdBy: null }]);
    // Another admin can end it.
    expect((await s.revoke(link.id)).statusCode).toBe(204);
  });
});

describe("the list", () => {
  it("shows every active link and the newest ended ones, newest first", async () => {
    const s = await scene("list");
    const row = (at: number, ended: object) => ({
      chartId: s.chartId,
      type: "link" as const,
      audience: "public" as const,
      name: `n${at}`,
      tokenHash: `${s.chartId}-${at}`,
      createdAt: new Date(Date.now() - 40 * DAY_MS + at * 1000),
      ...ended,
    });
    const count = INACTIVE_SHARE_LINK_LIST_LIMIT + 2;
    await db.shareLink.createMany({
      data: [
        row(0, {}),
        ...Array.from({ length: count }, (_, n) =>
          row(n + 1, n % 2 === 0 ? { revokedAt: new Date() } : { expiresAt: new Date(0) }),
        ),
      ],
    });
    const links = await s.list();
    expect(links.map((link) => link.name)).toEqual([
      ...Array.from({ length: INACTIVE_SHARE_LINK_LIST_LIMIT }, (_, n) => `n${count - n}`),
      "n0",
    ]);
    expect(links.slice(-3).map((link) => link.status)).toEqual(["expired", "revoked", "active"]);
  });
});

describe("ending a link", () => {
  it("revokes it once, and tells its viewers after the change is stored", async () => {
    const s = await scene("revoke");
    const { link } = await s.create();
    let storedFirst: Promise<Date | null | undefined> | undefined;
    const end = vi.spyOn(app.realtime, "endShareLink").mockImplementation((id) => {
      storedFirst ??= db.shareLink
        .findUnique({ where: { id } })
        .then((stored) => stored?.revokedAt);
    });
    expect((await s.revoke(link.id)).statusCode).toBe(204);
    expect(end).toHaveBeenCalledExactlyOnceWith(link.id);
    expect(await storedFirst).toBeInstanceOf(Date);
    end.mockRestore();
    const [revoked] = await s.list();
    expect(revoked).toMatchObject({ status: "revoked" });
    expect((await s.revoke(link.id)).statusCode).toBe(204);
    expect(await s.list()).toEqual([revoked]);
  });
});
