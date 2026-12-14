import { createHash, randomBytes } from "node:crypto";
import {
  INVITE_INVALID_MESSAGE,
  INVITE_TTL_MS,
  inviteCreateBodySchema,
  inviteTokenSchema,
  type WorkspaceResource,
  type WorkspaceRole,
} from "@livecolab/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { fieldErrors, type RateLimit } from "../auth/routes.js";
import { requestSession } from "../auth/session.js";
import type { Db } from "../db.js";
import { permissionGuard, workspaceLoader, type ResourceLoader } from "../permissions/guard.js";
import { userTokenBuckets } from "../ops/pipeline.js";
import { Prisma } from "../generated/prisma/client.js";

/** Invite page lookups and accepts per client IP (PROPOSAL, ARCHITECTURE.md section 7). */
export const INVITE_RATE_LIMIT: RateLimit = { max: 60, timeWindowMs: 60 * 1000 };

/**
 * The admin's list shows every active invite plus the newest used, revoked, and expired ones, up
 * to this many (PRD decisions), so an active invite can always be revoked.
 */
export const INACTIVE_INVITE_LIST_LIMIT = 100;

/** Most active (unused, unrevoked, unexpired) invites one workspace may have (PROPOSAL, PRD D35). */
export const MAX_ACTIVE_INVITES = 50;

/**
 * Invite creations per admin: a burst of 30, then one every 20 seconds (180 an hour) (PROPOSAL,
 * PRD D35). Kept in memory per server instance, like the operation rate limit.
 */
export const INVITE_CREATE_LIMIT = { burst: 30, perSecond: 1 / 20 };

export interface InviteRoutesOptions {
  db: Db;
  /** The app's public origin. Invite links start with it; the request's Host is never used. */
  appOrigin: string;
  /** Applies to `GET /api/invites/:token` and `POST /api/invites/:token/accept`, each. */
  rateLimit: RateLimit;
  /** Invite creations per admin. Default: `INVITE_CREATE_LIMIT`. */
  createLimit?: { burst: number; perSecond: number };
}

const inviteIdParamsSchema = z.strictObject({ inviteId: z.uuid() });
const tokenParamsSchema = z.strictObject({ token: inviteTokenSchema });
// Accept takes no input. A client may send no body or an empty JSON object.
const emptyBodySchema = z.strictObject({}).optional();

const INVITE_INVALID = { error: "invite_invalid", message: INVITE_INVALID_MESSAGE } as const;

/** SHA-256 of an invite token, hex encoded. Only this value is stored in the database. */
export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

interface InviteState {
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}

function inviteStatus(invite: InviteState, now: Date) {
  if (invite.revokedAt !== null) return "revoked";
  if (invite.usedAt !== null) return "used";
  if (invite.expiresAt.getTime() <= now.getTime()) return "expired";
  return "active";
}

const summarySelect = {
  id: true,
  role: true,
  createdAt: true,
  expiresAt: true,
  usedAt: true,
  revokedAt: true,
} as const;

function summary(
  invite: InviteState & { id: string; role: WorkspaceRole; createdAt: Date },
  now: Date,
) {
  return {
    id: invite.id,
    role: invite.role,
    status: inviteStatus(invite, now),
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
  };
}

type AcceptResult =
  | { kind: "invalid" }
  | {
      kind: "joined" | "member";
      workspace: { id: string; name: string };
      role: WorkspaceRole;
    };

export function inviteRoutes({
  db,
  appOrigin,
  rateLimit,
  createLimit = INVITE_CREATE_LIMIT,
}: InviteRoutesOptions) {
  const allowCreate = userTokenBuckets(createLimit);
  // The invite token routes act on a token the caller holds, never on a resource ID.
  const rateLimitConfig = {
    access: "self",
    rateLimit: { max: rateLimit.max, timeWindow: rateLimit.timeWindowMs },
  } as const;

  /** The link an admin copies for an invite token. */
  function inviteLink(token: string): string {
    return `${appOrigin}/invite/${token}`;
  }

  async function signedIn(request: FastifyRequest, reply: FastifyReply) {
    const session = await requestSession(db, request);
    if (session === null) {
      await reply.code(401).send({ error: "unauthenticated" });
    }
    return session;
  }

  /** Loads the invite named by the `:inviteId` parameter, with its stored workspace. */
  const loadInvite: ResourceLoader<WorkspaceResource & { inviteId: string }> = async (request) => {
    const params = inviteIdParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const invite = await db.invite.findUnique({
      where: { id: params.data.inviteId },
      select: { id: true, workspaceId: true },
    });
    return invite === null
      ? null
      : { kind: "workspace", workspaceId: invite.workspaceId, inviteId: invite.id };
  };
  const manageInvites = permissionGuard(db, "member.manage", workspaceLoader(db));
  const manageInvite = permissionGuard(db, "member.manage", loadInvite);
  /**
   * Marks the invite used and creates the membership in one transaction. The conditional update
   * lets only one accept use an invite. A caller who is already a member keeps their role, and
   * the invite stays unused (PRD decisions).
   */
  async function accept(tokenHash: string, userId: string): Promise<AcceptResult> {
    const now = new Date();
    return db.$transaction(async (tx) => {
      const invite = await tx.invite.findUnique({
        where: { tokenHash },
        select: {
          id: true,
          role: true,
          expiresAt: true,
          usedAt: true,
          revokedAt: true,
          workspace: { select: { id: true, name: true } },
        },
      });
      if (invite === null || inviteStatus(invite, now) !== "active") return { kind: "invalid" };
      const existing = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId: invite.workspace.id, userId } },
        select: { role: true },
      });
      if (existing !== null) {
        return { kind: "member", workspace: invite.workspace, role: existing.role };
      }
      const { count } = await tx.invite.updateMany({
        where: { id: invite.id, usedAt: null, revokedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now, usedById: userId },
      });
      if (count === 0) return { kind: "invalid" };
      await tx.membership.create({
        data: { workspaceId: invite.workspace.id, userId, role: invite.role },
      });
      return { kind: "joined", workspace: invite.workspace, role: invite.role };
    });
  }

  return async function invitePlugin(app: FastifyInstance): Promise<void> {
    // Admins create an invite with a role. The raw token and the link built from APP_ORIGIN are
    // in this response only; the database keeps the token's hash.
    app.post(
      "/workspaces/:id/invites",
      { preHandler: manageInvites.preHandler },
      async (request, reply) => {
        const { session, resource } = manageInvites.access(request);
        const parsed = inviteCreateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        if (!allowCreate(session.user.id)) {
          return reply.code(429).send({
            error: "rate_limited",
            message: "You’re creating invite links too quickly. Wait a minute and try again.",
          });
        }
        const token = randomBytes(32).toString("base64url");
        const now = new Date();
        const { workspaceId } = resource;
        const invite = await db.$transaction(async (tx) => {
          // Locks the workspace row, so concurrent creations cannot pass the cap together.
          await tx.$queryRaw`SELECT 1 FROM "workspaces" WHERE "id" = ${workspaceId}::uuid FOR UPDATE`;
          const active = await tx.invite.count({
            where: { workspaceId, usedAt: null, revokedAt: null, expiresAt: { gt: now } },
          });
          if (active >= MAX_ACTIVE_INVITES) return null;
          return tx.invite.create({
            data: {
              workspaceId,
              tokenHash: hashInviteToken(token),
              role: parsed.data.role,
              expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
              createdById: session.user.id,
              createdAt: now,
            },
            select: summarySelect,
          });
        });
        if (invite === null) {
          return reply.code(409).send({
            error: "too_many_invites",
            message: `This workspace has ${MAX_ACTIVE_INVITES} active invite links. Revoke one before creating another.`,
          });
        }
        return reply
          .code(201)
          .send({ invite: summary(invite, now), token, link: inviteLink(token) });
      },
    );

    // Admins list the workspace's invites, newest first: all active ones and the newest inactive
    // ones. Tokens are never listed.
    app.get(
      "/workspaces/:id/invites",
      { preHandler: manageInvites.preHandler },
      async (request) => {
        const { resource } = manageInvites.access(request);
        const now = new Date();
        const activeWhere = { usedAt: null, revokedAt: null, expiresAt: { gt: now } };
        const orderBy = [{ createdAt: "desc" }, { id: "desc" }] as const;
        const [active, inactive] = await Promise.all([
          db.invite.findMany({
            where: { workspaceId: resource.workspaceId, ...activeWhere },
            orderBy: [...orderBy],
            select: summarySelect,
          }),
          db.invite.findMany({
            where: { workspaceId: resource.workspaceId, NOT: activeWhere },
            orderBy: [...orderBy],
            take: INACTIVE_INVITE_LIST_LIMIT,
            select: summarySelect,
          }),
        ]);
        const invites = [...active, ...inactive].sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
        );
        return { invites: invites.map((invite) => summary(invite, now)) };
      },
    );

    // Admins revoke an invite. The workspace comes from the stored invite. Revoking an invite
    // that is already used or revoked changes nothing.
    app.delete(
      "/invites/:inviteId",
      { preHandler: manageInvite.preHandler },
      async (request, reply) => {
        const { session, resource } = manageInvite.access(request);
        // The admin condition is part of the update, like workspace rename.
        await db.invite.updateMany({
          where: {
            id: resource.inviteId,
            usedAt: null,
            revokedAt: null,
            workspace: { memberships: { some: { userId: session.user.id, role: "admin" } } },
          },
          data: { revokedAt: new Date() },
        });
        return reply.code(204).send();
      },
    );

    // A signed-in user sees which workspace and role the invite is for. Unknown, malformed,
    // expired, used, and revoked tokens all get the same answer.
    app.get("/invites/:token", { config: rateLimitConfig }, async (request, reply) => {
      const session = await signedIn(request, reply);
      if (session === null) return reply;
      const params = tokenParamsSchema.safeParse(request.params);
      if (!params.success) return reply.code(404).send(INVITE_INVALID);
      const invite = await db.invite.findUnique({
        where: { tokenHash: hashInviteToken(params.data.token) },
        select: {
          role: true,
          expiresAt: true,
          usedAt: true,
          revokedAt: true,
          workspace: {
            select: {
              id: true,
              name: true,
              memberships: { where: { userId: session.user.id }, select: { role: true } },
            },
          },
        },
      });
      if (invite === null || inviteStatus(invite, new Date()) !== "active") {
        return reply.code(404).send(INVITE_INVALID);
      }
      return {
        invite: {
          workspaceId: invite.workspace.id,
          workspaceName: invite.workspace.name,
          role: invite.role,
          memberRole: invite.workspace.memberships[0]?.role ?? null,
        },
      };
    });

    // Joins the workspace with the invite's role: 201 when the membership is created, 200 when
    // the caller was already a member (their role is unchanged).
    app.post("/invites/:token/accept", { config: rateLimitConfig }, async (request, reply) => {
      const session = await signedIn(request, reply);
      if (session === null) return reply;
      if (!emptyBodySchema.safeParse(request.body).success) {
        return reply
          .code(400)
          .send({ error: "invalid_input", fields: { _: "Unexpected fields." } });
      }
      const params = tokenParamsSchema.safeParse(request.params);
      if (!params.success) return reply.code(404).send(INVITE_INVALID);
      const tokenHash = hashInviteToken(params.data.token);
      let result: AcceptResult;
      try {
        result = await accept(tokenHash, session.user.id);
      } catch (err) {
        // A concurrent accept by the same user created the membership first.
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) {
          throw err;
        }
        result = await accept(tokenHash, session.user.id);
      }
      if (result.kind === "invalid") return reply.code(404).send(INVITE_INVALID);
      return reply.code(result.kind === "joined" ? 201 : 200).send({
        workspace: { ...result.workspace, role: result.role },
        alreadyMember: result.kind === "member",
      });
    });
  };
}
