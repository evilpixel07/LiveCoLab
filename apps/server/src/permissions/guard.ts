import {
  can,
  resourceWorkspaceId,
  type Membership,
  type PermissionAction,
  type Resource,
  type WorkspaceResource,
} from "@livecolab/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requestSession, type ActiveSession } from "../auth/session.js";
import type { Db, DbClient } from "../db.js";

/** What a route handler may use once the guard has let the request through. */
export interface Access<R extends Resource> {
  session: ActiveSession;
  membership: Membership;
  resource: R;
}

/**
 * Loads the resource a request names, with the workspace ID stored on its record, or returns
 * null when the parameters are malformed or no such resource exists. `caller` is the session the
 * guard already resolved, so loaders never resolve it again. Per-caller inputs, such as the
 * caller's override on a chart, must be loaded for `caller` (see `chartOverrides`).
 */
export type ResourceLoader<R extends Resource> = (
  request: FastifyRequest,
  caller: ActiveSession,
) => Promise<R | null>;

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const UNAUTHENTICATED = { error: "unauthenticated" } as const;

/** The outcome of checking a user's permission on a loaded resource. */
export type Authorization =
  { ok: true; membership: Membership } | { ok: false; reason: "not_member" | "forbidden" };

/**
 * Whether `userId` may take `action` on `resource`, judged by `can()` with the user's stored
 * membership in the workspace stored on the resource. HTTP guards and socket handlers both use it.
 */
export async function authorize(
  db: DbClient,
  userId: string,
  action: PermissionAction,
  resource: Resource,
): Promise<Authorization> {
  const workspaceId = resourceWorkspaceId(resource);
  const stored = await db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { role: true },
  });
  if (stored === null) return { ok: false, reason: "not_member" };
  const membership: Membership = { workspaceId, role: stored.role };
  if (!can({ kind: "user", userId, membership }, action, resource)) {
    return { ok: false, reason: "forbidden" };
  }
  return { ok: true, membership };
}

/**
 * A Fastify `preHandler` that lets a request through only if the signed-in caller may take
 * `action` on the resource it names (ARCHITECTURE.md section 6.3). No session: 401. Unknown
 * resource or not a member of its workspace: 404, so other workspaces' resources are not
 * revealed. A member without the permission: 403. The workspace always comes from the stored
 * record, never from the client.
 */
export function permissionGuard<R extends Resource>(
  db: Db,
  action: PermissionAction,
  load: ResourceLoader<R>,
) {
  const granted = new WeakMap<FastifyRequest, Access<R>>();

  async function preHandler(request: FastifyRequest, reply: FastifyReply) {
    const session = await requestSession(db, request);
    if (session === null) return reply.code(401).send(UNAUTHENTICATED);
    const resource = await load(request, session);
    if (resource === null) return reply.code(404).send(NOT_FOUND);
    const result = await authorize(db, session.user.id, action, resource);
    if (!result.ok) {
      return result.reason === "not_member"
        ? reply.code(404).send(NOT_FOUND)
        : reply.code(403).send(FORBIDDEN);
    }
    granted.set(request, { session, membership: result.membership, resource });
  }

  /** The guard's result for a request it let through. */
  function access(request: FastifyRequest): Access<R> {
    const result = granted.get(request);
    if (result === undefined) throw new Error(`permission guard for ${action} did not run`);
    return result;
  }

  return { preHandler, access };
}

const workspaceParamsSchema = z.strictObject({ id: z.uuid() });

/** A workspace with the fields its routes return. */
export type LoadedWorkspace = WorkspaceResource & {
  workspace: { id: string; name: string; createdAt: Date };
};

/** Loads the workspace named by the `:id` route parameter. */
export function workspaceLoader(db: Db): ResourceLoader<LoadedWorkspace> {
  return async (request) => {
    const params = workspaceParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const workspace = await db.workspace.findUnique({
      where: { id: params.data.id },
      select: { id: true, name: true, createdAt: true },
    });
    return workspace === null ? null : { kind: "workspace", workspaceId: workspace.id, workspace };
  };
}
