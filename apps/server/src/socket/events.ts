import type { PermissionAction } from "@livecolab/shared";
import type { RouteAccess } from "../permissions/declare.js";
import type { ClientToServerEvents } from "./server.js";

/**
 * How each client event on the `/` namespace is authorized (ARCHITECTURE.md sections 6.3 and
 * 10). A `PermissionAction` is checked with `can()` against the stored chart or workspace the
 * event names, on every event; `"self"` acts only on the caller's own subscription. The type requires an entry
 * for every event in `ClientToServerEvents`, and `permissions/routes.test.ts` checks that the
 * server listens to no other event.
 */
export const SOCKET_EVENT_ACCESS = {
  "chart:join": "chart.view",
  // Leaves the caller's own subscription; it never reads or changes chart data.
  "chart:leave": "self",
  // Checked again inside the operation's transaction, against the current stored state.
  "op:submit": "chart.edit",
  // Annotations and comments (annotations/model.ts): checked inside the change's transaction,
  // against the stored chart, annotation, or comment the event names.
  "annotation:create": "annotation.create",
  "annotation:update": "annotation.resolve",
  "annotation:delete": "annotation.resolve",
  "comment:create": "comment.create",
  "comment:update": "comment.editOwn",
  "comment:delete": "comment.deleteOwn",
  // Against the level `can()` found from stored records at `chart:join`, kept current by live
  // revocation (socket/presence.ts); never saved.
  "presence:cursor": "presence.cursor",
  // The workspace chat (chat/model.ts), against the stored workspace the event names; a message
  // is checked inside its transaction.
  "chat:join": "chat.read",
  "chat:send": "chat.send",
} as const satisfies Record<keyof ClientToServerEvents, PermissionAction | RouteAccess>;
