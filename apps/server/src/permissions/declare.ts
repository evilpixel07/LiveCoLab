import type { PermissionAction } from "@livecolab/shared";

/**
 * How a route or socket event that does not go through `can()` on a workspace resource is
 * authorized. Every HTTP route and client event declares exactly one of:
 *
 * - a `PermissionAction`, checked with `can()` against the stored resource it names (HTTP: the
 *   permission guard, whose preHandler carries the action; sockets: `SOCKET_EVENT_ACCESS`);
 * - `"public"`: open without a session (health check, sign-up, sign-in, CSRF token);
 * - `"self"`: needs a session and touches only the caller's own records (their session, their
 *   memberships, a workspace they create, an invite token they hold, their own subscriptions).
 *
 * `permissions/routes.test.ts` fails when a route or event declares none.
 */
export type RouteAccess = "public" | "self";

declare module "fastify" {
  interface FastifyContextConfig {
    /** For a route without the permission guard: why it needs none (see `RouteAccess`). */
    access?: RouteAccess;
  }
}

const GUARD_ACTION = Symbol("permission guard action");

type Tagged = { [GUARD_ACTION]?: PermissionAction };

/** Marks a permission guard's preHandler with the action it checks. */
export function tagGuard<F extends object>(preHandler: F, action: PermissionAction): F {
  Object.defineProperty(preHandler, GUARD_ACTION, { value: action });
  return preHandler;
}

/** The action a route's preHandler (one function or a list) checks with the guard, if any. */
export function guardActionOf(preHandler: unknown): PermissionAction | undefined {
  const handlers: unknown[] = Array.isArray(preHandler) ? preHandler : [preHandler];
  for (const handler of handlers) {
    if (typeof handler === "function") {
      const action = (handler as Tagged)[GUARD_ACTION];
      if (action !== undefined) return action;
    }
  }
  return undefined;
}
