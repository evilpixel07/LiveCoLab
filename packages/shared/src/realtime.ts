import { z } from "zod";
import { apiSourceStatusSchema } from "./apiSourceStatus.js";
import { chartTypeSchema } from "./charts.js";
import type { ChartLevel } from "./permissions/index.js";

// Socket.IO events on the `/` namespace (ARCHITECTURE.md section 10). Every client event's
// payload is validated with these schemas on the server.

/**
 * `chart:join`: subscribe to a chart's room and receive its state. A client that already has the
 * chart sends its last confirmed chart and dataset revisions; when the server still retains every
 * operation after both, it answers with `chart:replay` instead of a full `chart:snapshot`.
 */
export const chartJoinPayloadSchema = z.strictObject({
  chartId: z.uuid(),
  sinceRevision: z.int().nonnegative().optional(),
  sinceDatasetRevision: z.int().nonnegative().optional(),
});
export type ChartJoinPayload = z.infer<typeof chartJoinPayloadSchema>;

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

/**
 * `dataset:updated`: a dataset's data changed without operations (an import or API refresh replaced it, or its
 * transformation steps changed: `reason: "pipeline"`), or a chart now uses another dataset
 * (`reason: "switch"`, with `chartId`). Sent after commit to the
 * rooms of the charts concerned; clients rejoin to get the new snapshot.
 */
export const datasetUpdatedPayloadSchema = z.object({
  datasetId: z.string(),
  datasetRevision: z.int().positive(),
  reason: z.enum(["import", "switch", "pipeline", "refresh"]),
  chartId: z.string().optional(),
});
export type DatasetUpdatedPayload = z.infer<typeof datasetUpdatedPayloadSchema>;

/**
 * `dataset:refresh_failed`: an API dataset could not be refreshed. Its data and revision are
 * unchanged, from `lastSuccessAt`; `error` says why, in words. Sent to the rooms of the charts
 * using it.
 */
export const datasetRefreshFailedPayloadSchema = z.object({
  datasetId: z.string(),
  error: z.string(),
  lastSuccessAt: z.string().nullable(),
});
export type DatasetRefreshFailedPayload = z.infer<typeof datasetRefreshFailedPayloadSchema>;

/**
 * `dataset:checked`: an API dataset was refreshed and its data had not changed, so there is no
 * new revision, only a new status. Sent to the rooms of the charts using it.
 */
export const datasetCheckedPayloadSchema = z.object({
  datasetId: z.string(),
  source: apiSourceStatusSchema,
});
export type DatasetCheckedPayload = z.infer<typeof datasetCheckedPayloadSchema>;

/**
 * `comparison:updated`: the data of the dataset a chart compares with changed, in any way. Sent
 * after commit to the rooms of the charts comparing with it; clients load the comparison again.
 */
export const comparisonUpdatedPayloadSchema = z.object({
  datasetId: z.string(),
  datasetRevision: z.int().positive(),
});
export type ComparisonUpdatedPayload = z.infer<typeof comparisonUpdatedPayloadSchema>;

/** A dataset column. `unit` is set for API columns whose provider reports one, such as °C. */
export const datasetColumnSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  unit: z.string().optional(),
});
export type DatasetColumn = z.infer<typeof datasetColumnSchema>;

/**
 * `chart:snapshot`: the chart's head state at `revision` and its dataset at `datasetRevision`
 * (the same data `GET /api/charts/:id` returns, plus `chartId`). The web client parses it with
 * this schema before using it.
 */
const snapshotRowSchema = z.object({
  id: z.string(),
  data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});

/**
 * The dataset's rows after its transformation steps, as the server computed (and cached) them for
 * a snapshot, or where the steps stopped: the step and, for an expression, the character.
 */
export const pipelineOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    columns: z.array(datasetColumnSchema),
    rows: z.array(snapshotRowSchema),
  }),
  z.object({
    ok: z.literal(false),
    error: z.object({
      stepId: z.string(),
      stepIndex: z.int().nonnegative(),
      message: z.string(),
      position: z.int().nonnegative().optional(),
    }),
  }),
]);
export type PipelineOutput = z.infer<typeof pipelineOutputSchema>;

/**
 * `GET /api/charts/:id/comparison`: the dataset the chart compares with, after its steps; null
 * when the chart has no comparison. `unavailable` says nothing more than that the caller cannot
 * read it now: no ID, name, or rows (D52).
 */
export const chartComparisonResponseSchema = z.object({
  comparison: z
    .discriminatedUnion("status", [
      z.object({ status: z.literal("unavailable") }),
      z.object({
        status: z.literal("ok"),
        datasetId: z.string(),
        name: z.string(),
        revision: z.int().nonnegative(),
        output: pipelineOutputSchema,
      }),
    ])
    .nullable(),
});
export type ChartComparison = NonNullable<
  z.infer<typeof chartComparisonResponseSchema>["comparison"]
>;

export const chartSnapshotPayloadSchema = z.object({
  chartId: z.string(),
  chart: z.object({
    id: z.string(),
    workspaceId: z.string(),
    title: z.string(),
    type: chartTypeSchema,
    // Read-only datasets (public API sources) refuse cell and row operations.
    dataset: z.object({
      id: z.string(),
      name: z.string(),
      readOnly: z.boolean(),
      /** The public API it is fetched from; null for every other source. */
      source: apiSourceStatusSchema.nullable(),
    }),
  }),
  config: z.record(z.string(), z.unknown()),
  revision: z.int().nonnegative(),
  datasetRevision: z.int().nonnegative(),
  columns: z.array(datasetColumnSchema),
  /** The dataset's rows in order, or null when it has steps: the chart needs only `output`. */
  rows: z.array(snapshotRowSchema).nullable(),
  /**
   * The dataset's transformation steps (D43). Checked here only as a list: `pipelineSchema` in
   * `transform.ts` parses them (it cannot be imported here without a module cycle).
   */
  pipeline: z.array(z.record(z.string(), z.unknown())),
  /** Counts saved pipeline changes; a save names the version it started from (D43). */
  pipelineVersion: z.int().nonnegative(),
  /** What the chart draws when `pipeline` has steps; null when it has none (draw `rows`). */
  output: pipelineOutputSchema.nullable(),
  level: z.enum(["view", "edit", "manage"]),
});
export type ChartSnapshotPayload = z.infer<typeof chartSnapshotPayloadSchema>;

/**
 * A committed operation in `chart:replay`, as `op:applied` sent it. `authorId` is null when the
 * author's account no longer exists.
 */
export const replayedOpSchema = z.object({
  opId: z.string(),
  scope: z.enum(["chart", "dataset"]),
  scopeId: z.string(),
  revision: z.int().positive(),
  kind: z.enum(["setField", "setCell", "insertRow", "deleteRow"]),
  target: z.unknown(),
  value: z.unknown(),
  authorId: z.string().nullable(),
});
export type ReplayedOp = z.infer<typeof replayedOpSchema>;

/**
 * `chart:replay`: the operations committed after the revisions a rejoining client sent, in
 * revision order per scope, up to `revision` and `datasetRevision`. Sent instead of
 * `chart:snapshot` when the server still retains all of them (ARCHITECTURE.md section 5). The
 * web client parses it with this schema before using it.
 */
export const chartReplayPayloadSchema = z.object({
  chartId: z.string(),
  chartOps: z.array(replayedOpSchema),
  datasetOps: z.array(replayedOpSchema),
  revision: z.int().nonnegative(),
  datasetRevision: z.int().nonnegative(),
  /** The dataset's API source now: a refresh may have failed, which is not an operation. */
  source: apiSourceStatusSchema.nullable(),
});
export type ChartReplayPayload = z.infer<typeof chartReplayPayloadSchema>;

/** Acknowledgement of `chart:leave`. */
export type ChartLeaveAck = { ok: true } | { ok: false; code: ChartRoomErrorCode };
