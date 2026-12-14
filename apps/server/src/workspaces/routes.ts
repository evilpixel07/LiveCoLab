import { workspaceBodySchema, type WorkspaceRole } from "@livecolab/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fieldErrors } from "../auth/routes.js";
import { requestSession } from "../auth/session.js";
import type { Db } from "../db.js";
import { permissionGuard, workspaceLoader } from "../permissions/guard.js";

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

    // Every member can read the member list, oldest membership first.
    app.get("/:id/members", { preHandler: readWorkspace.preHandler }, async (request) => {
      const { resource } = readWorkspace.access(request);
      const members = await db.membership.findMany({
        where: { workspaceId: resource.workspaceId },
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
