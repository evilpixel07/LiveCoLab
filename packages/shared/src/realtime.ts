import { z } from "zod";
import type { ChartLevel } from "./permissions/index.js";

// Socket.IO events on the `/` namespace (ARCHITECTURE.md section 10). Every client event's
// payload is validated with these schemas on the server.

/** `chart:join`: subscribe to a chart's room and receive its snapshot. */
export const chartJoinPayloadSchema = z.strictObject({ chartId: z.uuid() });

/** `chart:leave`: stop receiving a joined chart's events. */
export const chartLeavePayloadSchema = z.strictObject({ chartId: z.uuid() });

/**
 * Why a `chart:join` or `chart:leave` was refused. `not_found` covers an unknown chart, a chart
 * in a workspace the caller does not belong to, and a chart the caller may not view, so the
 * answer never reveals whether the chart exists. `unauthenticated` means the session ended; the
 * server also sends `session:revoked` and disconnects. `unavailable` is a server-side failure.
 */
export type ChartRoomErrorCode =
  "invalid" | "not_found" | "not_joined" | "unauthenticated" | "unavailable";

/** Acknowledgement of `chart:join`. On success the `chart:snapshot` event was sent first. */
export type ChartJoinAck =
  { ok: true; chartId: string; level: ChartLevel } | { ok: false; code: ChartRoomErrorCode };

/**
 * `access:changed`: the caller's level on a joined chart changed after a committed access
 * change. `none` means the socket has left the chart's room and receives nothing more for it;
 * any other level means it stays subscribed at that level.
 */
export interface AccessChangedPayload {
  chartId: string;
  level: ChartLevel;
}

/** Acknowledgement of `chart:leave`. */
export type ChartLeaveAck = { ok: true } | { ok: false; code: ChartRoomErrorCode };
