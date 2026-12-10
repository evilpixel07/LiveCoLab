import { workspaceBodySchema, type WorkspaceRole } from "@livecolab/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import { requestSession, type ActiveSession } from "../auth/session.js";
import type { Db } from "../db.js";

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

const workspaceParamsSchema = z.strictObject({ id: z.uuid() });

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;

const workspaceSelect = { id: true, name: true, createdAt: true } as const;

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

  /**
   * The caller's membership in the workspace named by the `:id` parameter, or null after
   * answering 404. The workspace comes from the stored membership row, so a non-member, an
   * unknown ID, and a malformed ID all look the same.
   *
   * This is the minimal check for workspace reads and admin-only actions. The shared `can()`
   * resolver and its HTTP guard replace it, and must keep the 404 for non-members.
   */
  async function membershipFor(
    session: ActiveSession,
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const params = workspaceParamsSchema.safeParse(request.params);
    if (!params.success) {
      await reply.code(404).send(NOT_FOUND);
      return null;
    }
    const membership = await db.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: params.data.id, userId: session.user.id } },
      select: { role: true, workspace: { select: workspaceSelect } },
    });
    if (membership === null) {
      await reply.code(404).send(NOT_FOUND);
    }
    return membership;
  }

  return async function workspacePlugin(app: FastifyInstance): Promise<void> {
    // The caller's workspaces, oldest membership first. The client opens the first one after
    // sign-in.
    app.get("/", async (request, reply) => {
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
    app.post("/", async (request, reply) => {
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

    app.get("/:id", async (request, reply) => {
      const session = await signedIn(request, reply);
      if (session === null) return reply;
      const membership = await membershipFor(session, request, reply);
      if (membership === null) return reply;
      return { workspace: summary(membership.workspace, membership.role) };
    });

    // Rename: admins only. Non-members get 404, other members 403.
    app.patch("/:id", async (request, reply) => {
      const session = await signedIn(request, reply);
      if (session === null) return reply;
      const membership = await membershipFor(session, request, reply);
      if (membership === null) return reply;
      if (membership.role !== "admin") {
        return reply.code(403).send(FORBIDDEN);
      }
      const parsed = workspaceBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      // The admin condition is part of the update, so a role change that commits between the
      // check above and this statement cannot let a former admin rename the workspace.
      const { count } = await db.workspace.updateMany({
        where: {
          id: membership.workspace.id,
          memberships: { some: { userId: session.user.id, role: "admin" } },
        },
        data: { name: parsed.data.name },
      });
      if (count === 0) {
        return reply.code(403).send(FORBIDDEN);
      }
      return { workspace: summary({ ...membership.workspace, name: parsed.data.name }, "admin") };
    });

    // Every member can read the member list, oldest membership first.
    app.get("/:id/members", async (request, reply) => {
      const session = await signedIn(request, reply);
      if (session === null) return reply;
      const membership = await membershipFor(session, request, reply);
      if (membership === null) return reply;
      const members = await db.membership.findMany({
        where: { workspaceId: membership.workspace.id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          role: true,
          createdAt: true,
          user: { select: { id: true, email: true, displayName: true } },
        },
      });
      return {
        members: members.map((m) => ({
          userId: m.user.id,
          email: m.user.email,
          displayName: m.user.displayName,
          role: m.role,
          joinedAt: m.createdAt,
        })),
      };
    });
  };
}
