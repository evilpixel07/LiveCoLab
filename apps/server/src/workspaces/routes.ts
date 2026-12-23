import {
  memberRoleBodySchema,
  workspaceBodySchema,
  type WorkspaceResource,
  type WorkspaceRole,
} from "@livecolab/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import { requestSession } from "../auth/session.js";
import type { Db, DbClient } from "../db.js";
import { permissionGuard, workspaceLoader, type ResourceLoader } from "../permissions/guard.js";

export interface WorkspaceRoutesOptions {
  db: Db;
}

/** A workspace as its member sees it: the workspace and the caller's role in it. */
export interface WorkspaceSummary {
  id: string;
  name: string;
  role: WorkspaceRole;
  createdAt: Date;
}

const FORBIDDEN = { error: "forbidden" } as const;
const workspaceSelect = { id: true, name: true, createdAt: true } as const;

const memberSelect = {
  role: true,
  createdAt: true,
  user: { select: { id: true, email: true, displayName: true } },
} as const;

type StoredMember = {
  role: WorkspaceRole;
  createdAt: Date;
  user: { id: string; email: string; displayName: string };
};

function memberView(m: StoredMember) {
  return {
    userId: m.user.id,
    email: m.user.email,
    displayName: m.user.displayName,
    role: m.role,
    joinedAt: m.createdAt,
  };
}

/** A workspace and the member a members route names. */
type MemberResource = WorkspaceResource & { targetUserId: string };

const memberParamsSchema = z.strictObject({ id: z.uuid(), userId: z.uuid() });

/**
 * Loads the workspace of `/:id/members/:userId` with the stored membership it names, or null
 * (404) when either does not exist; the workspace comes from the stored membership.
 */
function memberLoader(db: Db): ResourceLoader<MemberResource> {
  return async (request) => {
    const params = memberParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const member = await db.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: params.data.id, userId: params.data.userId } },
      select: { workspaceId: true, userId: true },
    });
    return member === null
      ? null
      : { kind: "workspace", workspaceId: member.workspaceId, targetUserId: member.userId };
  };
}

/** A refused member change, thrown inside its transaction so nothing commits. */
class MemberChangeRefused extends Error {
  constructor(
    readonly status: 403 | 404 | 409,
    readonly body: object,
  ) {
    super("member change refused");
  }
}

const LAST_ADMIN = new MemberChangeRefused(409, {
  error: "last_admin",
  message: "A workspace needs at least one admin. Make someone else an admin first.",
});

/**
 * Runs a member change in one transaction that locks the workspace's admin memberships, so two
 * concurrent changes cannot both remove the last admins. Re-checks under the lock that the
 * caller is still an admin and that the member still exists. Returns the change's result, or
 * the refusal.
 */
async function changeMembers<T>(
  db: Db,
  callerId: string,
  resource: MemberResource,
  change: (tx: DbClient, adminIds: string[]) => Promise<T>,
): Promise<T | MemberChangeRefused> {
  try {
    return await db.$transaction(async (tx) => {
      const admins = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT "user_id" FROM "memberships"
        WHERE "workspace_id" = ${resource.workspaceId}::uuid AND "role" = 'admin'
        ORDER BY "user_id" FOR UPDATE`;
      const adminIds = admins.map((row) => row.user_id);
      if (!adminIds.includes(callerId)) {
        throw new MemberChangeRefused(403, FORBIDDEN);
      }
      const target = await tx.membership.findUnique({
        where: {
          workspaceId_userId: { workspaceId: resource.workspaceId, userId: resource.targetUserId },
        },
        select: { id: true },
      });
      if (target === null) throw new MemberChangeRefused(404, { error: "not_found" });
      return await change(tx, adminIds);
    });
  } catch (err) {
    if (err instanceof MemberChangeRefused) return err;
    throw err;
  }
}

function summary(
  workspace: { id: string; name: string; createdAt: Date },
  role: WorkspaceRole,
): WorkspaceSummary {
  return { id: workspace.id, name: workspace.name, role, createdAt: workspace.createdAt };
}

export function workspaceRoutes({ db }: WorkspaceRoutesOptions) {
  /** The signed-in session, or null after answering 401. */
  async function signedIn(request: FastifyRequest, reply: FastifyReply) {
    const session = await requestSession(db, request);
    if (session === null) {
      await reply.code(401).send({ error: "unauthenticated" });
    }
    return session;
  }

  const loadWorkspace = workspaceLoader(db);
  const readWorkspace = permissionGuard(db, "workspace.read", loadWorkspace);
  const manageWorkspace = permissionGuard(db, "workspace.manage", loadWorkspace);
  const manageMembers = permissionGuard(db, "member.manage", memberLoader(db));

  return async function workspacePlugin(app: FastifyInstance): Promise<void> {
    // The caller's workspaces, oldest membership first. The client opens the first one after
    // sign-in.
    app.get("/", { config: { access: "self" } }, async (request, reply) => {
      const session = await signedIn(request, reply);
      if (session === null) return reply;
      const memberships = await db.membership.findMany({
        where: { userId: session.user.id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { role: true, workspace: { select: workspaceSelect } },
      });
      return { workspaces: memberships.map((m) => summary(m.workspace, m.role)) };
    });

    // One statement creates the workspace and the creator's admin membership, so both exist or
    // neither does.
    app.post("/", { config: { access: "self" } }, async (request, reply) => {
      const session = await signedIn(request, reply);
      if (session === null) return reply;
      const parsed = workspaceBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      const workspace = await db.workspace.create({
        data: {
          name: parsed.data.name,
          createdById: session.user.id,
          memberships: { create: { userId: session.user.id, role: "admin" } },
        },
        select: workspaceSelect,
      });
      return reply.code(201).send({ workspace: summary(workspace, "admin") });
    });

    app.get("/:id", { preHandler: readWorkspace.preHandler }, async (request) => {
      const { resource, membership } = readWorkspace.access(request);
      return { workspace: summary(resource.workspace, membership.role) };
    });

    // Rename: admins only. Non-members get 404, other members 403.
    app.patch("/:id", { preHandler: manageWorkspace.preHandler }, async (request, reply) => {
      const { session, resource } = manageWorkspace.access(request);
      const parsed = workspaceBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      // The admin condition is part of the update, so a role change that commits between the
      // guard's check and this statement cannot let a former admin rename the workspace.
      const { count } = await db.workspace.updateMany({
        where: {
          id: resource.workspaceId,
          memberships: { some: { userId: session.user.id, role: "admin" } },
        },
        data: { name: parsed.data.name },
      });
      if (count === 0) {
        return reply.code(403).send(FORBIDDEN);
      }
      return { workspace: summary({ ...resource.workspace, name: parsed.data.name }, "admin") };
    });

    // Changes a member's role (admins only). After the commit, the member's open charts are
    // re-checked, so a downgrade reaches them at once (ARCHITECTURE.md section 6.4).
    app.patch(
      "/:id/members/:userId",
      { preHandler: manageMembers.preHandler },
      async (request, reply) => {
        const { session, resource } = manageMembers.access(request);
        const parsed = memberRoleBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const { workspaceId, targetUserId } = resource;
        const { role } = parsed.data;
        const outcome = await changeMembers(db, session.user.id, resource, async (tx, admins) => {
          if (role !== "admin" && admins.length === 1 && admins[0] === targetUserId) {
            throw LAST_ADMIN;
          }
          return tx.membership.update({
            where: { workspaceId_userId: { workspaceId, userId: targetUserId } },
            data: { role },
            select: memberSelect,
          });
        });
        if (outcome instanceof MemberChangeRefused)
          return reply.code(outcome.status).send(outcome.body);
        await app.realtime.recomputeChartAccess({ userId: targetUserId });
        return { member: memberView(outcome) };
      },
    );

    // Removes a member (admins only, including an admin leaving), with their per-chart
    // overrides in the workspace. After the commit, their open charts and
    // the chat there are closed.
    app.delete(
      "/:id/members/:userId",
      { preHandler: manageMembers.preHandler },
      async (request, reply) => {
        const { session, resource } = manageMembers.access(request);
        const { workspaceId, targetUserId } = resource;
        const outcome = await changeMembers(db, session.user.id, resource, async (tx, admins) => {
          if (admins.length === 1 && admins[0] === targetUserId) throw LAST_ADMIN;
          await tx.chartAccess.deleteMany({
            where: { userId: targetUserId, chart: { workspaceId } },
          });
          await tx.membership.delete({
            where: { workspaceId_userId: { workspaceId, userId: targetUserId } },
          });
          return null;
        });
        if (outcome instanceof MemberChangeRefused)
          return reply.code(outcome.status).send(outcome.body);
        await app.realtime.recomputeChartAccess({ userId: targetUserId });
        await app.realtime.recheckChat(targetUserId);
        return reply.code(204).send();
      },
    );

    // Every member can read the member list, oldest membership first.
    app.get("/:id/members", { preHandler: readWorkspace.preHandler }, async (request) => {
      const { resource } = readWorkspace.access(request);
      const members = await db.membership.findMany({
        where: { workspaceId: resource.workspaceId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: memberSelect,
      });
      return { members: members.map(memberView) };
    });
  };
}
