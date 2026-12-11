import { z } from "zod";
import { chartTypeSchema } from "./charts.js";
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

/** A dataset column: stable ID, display name, and value type. */
export const datasetColumnSchema = z.object({ id: z.string(), name: z.string(), type: z.string() });
export type DatasetColumn = z.infer<typeof datasetColumnSchema>;

/**
 * `chart:snapshot`: the chart's head state at `revision` and its dataset at `datasetRevision`
 * (the same data `GET /api/charts/:id` returns, plus `chartId`). The web client parses it with
 * this schema before using it.
 */
export const chartSnapshotPayloadSchema = z.object({
  chartId: z.string(),
  chart: z.object({
    id: z.string(),
    workspaceId: z.string(),
    title: z.string(),
    type: chartTypeSchema,
    dataset: z.object({ id: z.string(), name: z.string() }),
  }),
  config: z.record(z.string(), z.unknown()),
  revision: z.int().nonnegative(),
  datasetRevision: z.int().nonnegative(),
  columns: z.array(datasetColumnSchema),
  rows: z.array(
    z.object({
      id: z.string(),
      data: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
    }),
  ),
  level: z.enum(["view", "edit", "manage"]),
});
export type ChartSnapshotPayload = z.infer<typeof chartSnapshotPayloadSchema>;

/** Acknowledgement of `chart:leave`. */
export type ChartLeaveAck = { ok: true } | { ok: false; code: ChartRoomErrorCode };
