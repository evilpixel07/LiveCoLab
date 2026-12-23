import {
  MAX_ANNOTATIONS_PER_CHART,
  MAX_COMMENTS_PER_ANNOTATION,
  annotationAnchorSchema,
  type Annotation,
  type AnnotationAnchor,
  type AnnotationErrorCode,
  type AnnotationStatus,
  type AnnotationSummary,
  type ChartResource,
  type Comment,
  type PermissionAction,
  type Resource,
} from "@livecolab/shared";
import { loadChartResource } from "../charts/access.js";
import type { Db, DbClient } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot, OrderedDelivery } from "../ops/ordered-delivery.js";
import { authorize } from "../permissions/guard.js";
import { chartRoom } from "../socket/chart-room.js";
import type { RealtimeServer, ServerToClientEvents } from "../socket/server.js";

// Annotations and comment threads (EXP-05, PRD D54). The HTTP routes and the socket events both
// call these functions, so both check the same permissions the same way: with `can()` against
// the stored chart, annotation, or comment, inside the transaction, after the chart's row lock.
// Every change to a chart's annotations takes that lock, so its events go out in commit order,
// and only after commit, to the chart's room. Only signed-in members who may view the chart are
// in that room; token viewers never are (A4).

/** A refusal, as the socket ack's code; the HTTP routes map it to a status. */
export class AnnotationRefused extends Error {
  constructor(readonly code: AnnotationErrorCode) {
    super(code);
  }
}

export interface AnnotationDeps {
  db: Db;
  io: RealtimeServer;
  delivery: OrderedDelivery;
}

type ChartEvent = {
  [E in keyof ServerToClientEvents]: { name: E; payload: Parameters<ServerToClientEvents[E]>[0] };
}[keyof ServerToClientEvents];

const annotationSelect = {
  id: true,
  chartId: true,
  number: true,
  anchor: true,
  status: true,
  orphaned: true,
  version: true,
  authorId: true,
  createdAt: true,
  author: { select: { displayName: true } },
} satisfies Prisma.AnnotationSelect;

const commentSelect = {
  id: true,
  annotationId: true,
  position: true,
  authorId: true,
  body: true,
  createdAt: true,
  editedAt: true,
  deletedAt: true,
  author: { select: { displayName: true } },
} satisfies Prisma.CommentSelect;

type StoredAnnotation = Prisma.AnnotationGetPayload<{ select: typeof annotationSelect }>;
type StoredComment = Prisma.CommentGetPayload<{ select: typeof commentSelect }>;

function summaryOf(stored: StoredAnnotation): AnnotationSummary {
  return {
    id: stored.id,
    chartId: stored.chartId,
    number: stored.number,
    anchor: annotationAnchorSchema.parse(stored.anchor),
    status: stored.status,
    orphaned: stored.orphaned,
    version: stored.version,
    authorId: stored.authorId,
    authorName: stored.author.displayName,
    createdAt: stored.createdAt.toISOString(),
  };
}

/** A deleted comment keeps its place, without its text or author (PRD D54). */
function commentOf(stored: StoredComment): Comment {
  const deleted = stored.deletedAt !== null;
  return {
    id: stored.id,
    annotationId: stored.annotationId,
    position: stored.position,
    authorId: deleted ? null : stored.authorId,
    authorName: deleted ? null : stored.author.displayName,
    body: deleted ? null : stored.body,
    deleted,
    edited: stored.editedAt !== null,
    createdAt: stored.createdAt.toISOString(),
  };
}

/** Every annotation of a chart with its thread, by number. The caller has checked `chart.view`. */
export async function listAnnotations(db: DbClient, chartId: string): Promise<Annotation[]> {
  const stored = await db.annotation.findMany({
    where: { chartId },
    orderBy: { number: "asc" },
    select: {
      ...annotationSelect,
      comments: { select: commentSelect, orderBy: { position: "asc" } },
    },
  });
  return stored.map(({ comments, ...annotation }) => ({
    ...summaryOf(annotation),
    comments: comments.map(commentOf),
  }));
}

/**
 * The chart an annotation or comment belongs to, read before the lock; null when it does not
 * exist. Inside the lock the record is read again.
 */
async function chartOfAnnotation(db: Db, annotationId: string): Promise<string | null> {
  const found = await db.annotation.findUnique({
    where: { id: annotationId },
    select: { chartId: true },
  });
  return found?.chartId ?? null;
}

async function chartOfComment(db: Db, commentId: string): Promise<string | null> {
  const found = await db.comment.findUnique({
    where: { id: commentId },
    select: { annotation: { select: { chartId: true } } },
  });
  return found?.annotation.chartId ?? null;
}

interface Locked {
  tx: Prisma.TransactionClient;
  chart: ChartResource;
  datasetId: string;
  userId: string;
  /** Refuses unless `can()` allows the action on the resource, as stored now. */
  allow: (action: PermissionAction, resource: Resource) => Promise<void>;
}

/**
 * Runs `work` in one transaction holding the chart's row lock, then sends its events to the
 * chart's room after commit, in the order the changes committed. An unknown chart is `not_found`.
 */
async function inChart<T>(
  { db, io, delivery }: AnnotationDeps,
  chartId: string | null,
  userId: string,
  work: (locked: Locked) => Promise<{ result: T; events: ChartEvent[] }>,
): Promise<T> {
  if (chartId === null) throw new AnnotationRefused("not_found");
  const key = `annotations:${chartId}`;
  const held: { slot?: DeliverySlot; ended?: boolean } = {};
  let done: { result: T; events: ChartEvent[] };
  try {
    done = await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ dataset_id: string }[]>`
        SELECT dataset_id FROM charts WHERE id = ${chartId}::uuid FOR NO KEY UPDATE`;
      if (locked === undefined) throw new AnnotationRefused("not_found");
      // A transaction that already ended must not take a place in the delivery order.
      if (held.ended === true) throw new AnnotationRefused("unavailable");
      held.slot = delivery.reserve(key);
      const chart = await loadChartResource(tx, chartId, userId);
      if (chart === null) throw new AnnotationRefused("not_found");
      const allow = async (action: PermissionAction, resource: Resource) => {
        const access = await authorize(tx, userId, action, resource);
        if (access.ok) return;
        // Not a member, or a chart they cannot view: as if it did not exist.
        throw new AnnotationRefused(access.reason === "forbidden" ? "forbidden" : "not_found");
      };
      return work({ tx, chart, datasetId: locked.dataset_id, userId, allow });
    });
  } catch (err) {
    held.ended = true;
    if (held.slot !== undefined) delivery.settle(key, held.slot, null);
    throw err;
  }
  const { slot } = held;
  if (slot !== undefined) {
    await new Promise<void>((sent) => {
      delivery.settle(key, slot, () => {
        for (const event of done.events) {
          // Each payload matches its event name by construction of `ChartEvent`.
          (io.to(chartRoom(chartId)).emit as (name: string, payload: unknown) => void)(
            event.name,
            event.payload,
          );
        }
        sent();
      });
    });
  }
  return done.result;
}

/** Checks a new anchor against the chart's data: a point must name a row of its dataset. */
async function checkAnchor(
  tx: Prisma.TransactionClient,
  datasetId: string,
  anchor: AnnotationAnchor,
) {
  if (anchor.kind !== "point") return;
  const row = await tx.datasetRow.findUnique({
    where: { datasetId_rowId: { datasetId, rowId: anchor.rowId } },
    select: { rowId: true },
  });
  if (row === null) throw new AnnotationRefused("invalid");
}

/** Creates an annotation with its first comment (`annotation.create`). */
export async function createAnnotation(
  deps: AnnotationDeps,
  userId: string,
  chartId: string,
  input: { anchor: AnnotationAnchor; body: string },
): Promise<Annotation> {
  return inChart(deps, chartId, userId, async ({ tx, chart, datasetId, allow }) => {
    await allow("annotation.create", chart);
    const count = await tx.annotation.count({ where: { chartId } });
    if (count >= MAX_ANNOTATIONS_PER_CHART) throw new AnnotationRefused("limit_reached");
    await checkAnchor(tx, datasetId, input.anchor);
    const { annotationSeq: number } = await tx.chart.update({
      where: { id: chartId },
      data: { annotationSeq: { increment: 1 } },
      select: { annotationSeq: true },
    });
    const created = await tx.annotation.create({
      data: {
        chartId,
        workspaceId: chart.workspaceId,
        datasetId,
        number,
        anchor: input.anchor,
        authorId: userId,
        commentSeq: 1,
        comments: { create: { position: 1, authorId: userId, body: input.body } },
      },
      select: { ...annotationSelect, comments: { select: commentSelect } },
    });
    const { comments, ...annotation } = created;
    const result = { ...summaryOf(annotation), comments: comments.map(commentOf) };
    return { result, events: [{ name: "annotation:created", payload: { annotation: result } }] };
  });
}

/** Reads an annotation of the locked chart as an authored resource; `not_found` when gone. */
async function lockedAnnotation({ tx, chart }: Locked, annotationId: string) {
  const stored = await tx.annotation.findFirst({
    where: { id: annotationId, chartId: chart.chartId },
    select: annotationSelect,
  });
  if (stored === null) throw new AnnotationRefused("not_found");
  return { stored, resource: { kind: "annotation", chart, authorId: stored.authorId } as const };
}

/**
 * Resolves or reopens an annotation (`annotation.resolve`: its author while they can view the
 * chart, or edit access). Orphaned stays as it is. The same status again changes nothing.
 */
export async function setAnnotationStatus(
  deps: AnnotationDeps,
  userId: string,
  annotationId: string,
  status: AnnotationStatus,
): Promise<AnnotationSummary> {
  const chartId = await chartOfAnnotation(deps.db, annotationId);
  return inChart(deps, chartId, userId, async (locked) => {
    const { stored, resource } = await lockedAnnotation(locked, annotationId);
    await locked.allow("annotation.resolve", resource);
    if (stored.status === status) return { result: summaryOf(stored), events: [] };
    const updated = await locked.tx.annotation.update({
      where: { id: annotationId },
      data: { status, version: { increment: 1 } },
      select: annotationSelect,
    });
    const result = summaryOf(updated);
    return { result, events: [{ name: "annotation:updated", payload: { annotation: result } }] };
  });
}

/** Deletes an annotation and its whole thread: allowed to whoever may resolve it (PRD D54). */
export async function deleteAnnotation(
  deps: AnnotationDeps,
  userId: string,
  annotationId: string,
): Promise<void> {
  const chartId = await chartOfAnnotation(deps.db, annotationId);
  await inChart(deps, chartId, userId, async (locked) => {
    const { resource } = await lockedAnnotation(locked, annotationId);
    await locked.allow("annotation.resolve", resource);
    await locked.tx.annotation.delete({ where: { id: annotationId } });
    const payload = { chartId: locked.chart.chartId, annotationId };
    return { result: undefined, events: [{ name: "annotation:deleted", payload }] };
  });
}

/** Adds a reply at the end of a thread (`comment.create`). */
export async function createComment(
  deps: AnnotationDeps,
  userId: string,
  annotationId: string,
  body: string,
): Promise<Comment> {
  const chartId = await chartOfAnnotation(deps.db, annotationId);
  return inChart(deps, chartId, userId, async (locked) => {
    const { resource } = await lockedAnnotation(locked, annotationId);
    await locked.allow("comment.create", resource);
    const { commentSeq: position } = await locked.tx.annotation.update({
      where: { id: annotationId },
      data: { commentSeq: { increment: 1 } },
      select: { commentSeq: true },
    });
    if (position > MAX_COMMENTS_PER_ANNOTATION) throw new AnnotationRefused("limit_reached");
    const created = await locked.tx.comment.create({
      data: { annotationId, position, authorId: userId, body },
      select: commentSelect,
    });
    const comment = commentOf(created);
    const payload = { chartId: locked.chart.chartId, comment };
    return { result: comment, events: [{ name: "comment:created", payload }] };
  });
}

/** Reads a comment of the locked chart as an authored resource; deleted ones are `not_found`. */
async function lockedComment({ tx, chart }: Locked, commentId: string) {
  const stored = await tx.comment.findFirst({
    where: { id: commentId, deletedAt: null, annotation: { chartId: chart.chartId } },
    select: commentSelect,
  });
  if (stored === null) throw new AnnotationRefused("not_found");
  return { stored, resource: { kind: "comment", chart, authorId: stored.authorId } as const };
}

/** Changes a comment's text (`comment.editOwn`). */
export async function editComment(
  deps: AnnotationDeps,
  userId: string,
  commentId: string,
  body: string,
): Promise<Comment> {
  const chartId = await chartOfComment(deps.db, commentId);
  return inChart(deps, chartId, userId, async (locked) => {
    const { resource } = await lockedComment(locked, commentId);
    await locked.allow("comment.editOwn", resource);
    const updated = await locked.tx.comment.update({
      where: { id: commentId },
      data: { body, editedAt: new Date() },
      select: commentSelect,
    });
    const comment = commentOf(updated);
    const payload = { chartId: locked.chart.chartId, comment };
    return { result: comment, events: [{ name: "comment:updated", payload }] };
  });
}

/**
 * Deletes a comment (`comment.deleteOwn`: the author, or admins and managers for any). Its text
 * is cleared and a "Comment deleted" placeholder keeps its place (PRD D54).
 */
export async function deleteComment(
  deps: AnnotationDeps,
  userId: string,
  commentId: string,
): Promise<Comment> {
  const chartId = await chartOfComment(deps.db, commentId);
  return inChart(deps, chartId, userId, async (locked) => {
    const { resource } = await lockedComment(locked, commentId);
    await locked.allow("comment.deleteOwn", resource);
    const updated = await locked.tx.comment.update({
      where: { id: commentId },
      data: { body: "", deletedAt: new Date() },
      select: commentSelect,
    });
    const comment = commentOf(updated);
    const payload = { chartId: locked.chart.chartId, comment };
    return { result: comment, events: [{ name: "comment:deleted", payload }] };
  });
}

/**
 * What may have removed annotations' targets, in a transaction that changed a dataset's rows or
 * a chart's dataset:
 * - `rows`: these rows were deleted;
 * - `cell`: a cell of `columnId` changed from `previous`;
 * - `dataset`: the dataset's data was replaced or refreshed;
 * - `chart`: the chart now uses another dataset.
 */
export type OrphanCause =
  | { kind: "rows"; datasetId: string; rows: { rowId: string; data: Prisma.JsonValue }[] }
  | { kind: "cell"; datasetId: string; columnId: string; previous: Prisma.JsonValue }
  | { kind: "dataset"; datasetId: string }
  | { kind: "chart"; chartId: string };

/**
 * Marks orphaned, in the caller's transaction, every annotation whose point or category the
 * change removed (AC-EXP-05-4): a point whose row is gone, a category no row of its dataset has
 * any more (checked only when its column is a stored column, not one a step computes), and
 * either kind on a chart that now uses another dataset. Regions are never orphaned, and an
 * orphaned annotation stays orphaned. Returns the changed annotations, to send after commit
 * with `sendAnnotationsUpdated`.
 */
export async function orphanAnnotations(
  tx: Prisma.TransactionClient,
  cause: OrphanCause,
): Promise<AnnotationSummary[]> {
  let scope: Prisma.Sql;
  if (cause.kind === "chart") {
    scope = Prisma.sql`a.chart_id = ${cause.chartId}::uuid`;
  } else if (cause.kind === "rows") {
    const rowIds = cause.rows.map((row) => row.rowId);
    const values = JSON.stringify(cause.rows.map((row) => row.data));
    scope = Prisma.sql`a.dataset_id = ${cause.datasetId}::uuid AND (
      (a.anchor->>'kind' = 'point' AND a.anchor->>'rowId' = ANY(${rowIds}::text[]))
      OR (a.anchor->>'kind' = 'category' AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(${values}::jsonb) AS gone(data)
        WHERE gone.data -> (a.anchor->>'columnId') = a.anchor->'value')))`;
  } else if (cause.kind === "cell") {
    scope = Prisma.sql`a.dataset_id = ${cause.datasetId}::uuid
      AND a.anchor->>'kind' = 'category' AND a.anchor->>'columnId' = ${cause.columnId}
      AND a.anchor->'value' = ${JSON.stringify(cause.previous)}::jsonb`;
  } else {
    scope = Prisma.sql`a.dataset_id = ${cause.datasetId}::uuid`;
  }
  const orphaned = await tx.$queryRaw<{ id: string }[]>`
    UPDATE annotations AS a
    SET orphaned = true, version = a.version + 1, updated_at = now()
    FROM charts AS c
    WHERE c.id = a.chart_id AND NOT a.orphaned AND a.anchor->>'kind' IN ('point', 'category')
      AND ${scope}
      AND (
        c.dataset_id <> a.dataset_id
        OR (a.anchor->>'kind' = 'point' AND NOT EXISTS (
          SELECT 1 FROM dataset_rows AS r
          WHERE r.dataset_id = a.dataset_id AND r.row_id = (a.anchor->>'rowId')::uuid))
        OR (a.anchor->>'kind' = 'category'
          AND EXISTS (
            SELECT 1 FROM datasets AS d, jsonb_array_elements(d.columns) AS col
            WHERE d.id = a.dataset_id AND col->>'id' = a.anchor->>'columnId')
          AND NOT EXISTS (
            SELECT 1 FROM dataset_rows AS r
            WHERE r.dataset_id = a.dataset_id
              AND r.data -> (a.anchor->>'columnId') = a.anchor->'value')))
    RETURNING a.id`;
  if (orphaned.length === 0) return [];
  const stored = await tx.annotation.findMany({
    where: { id: { in: orphaned.map((row) => row.id) } },
    orderBy: [{ chartId: "asc" }, { number: "asc" }],
    select: annotationSelect,
  });
  return stored.map(summaryOf);
}

/**
 * Fits a restored chart's annotations to the data it has now (PRD D60): one whose point or
 * category is there is attached to it, also when it was orphaned before or the data is in a copy,
 * whose rows and columns keep their IDs; any other is orphaned. A category in a column that a
 * step makes counts as there while the dataset has that step. Returns the changed annotations.
 */
export async function reattachAnnotations(
  tx: Prisma.TransactionClient,
  chartId: string,
): Promise<AnnotationSummary[]> {
  const changed = await tx.$queryRaw<{ id: string }[]>`
    WITH placed AS (
      SELECT a.id, c.dataset_id, CASE WHEN a.anchor->>'kind' = 'point' THEN EXISTS (
          SELECT 1 FROM dataset_rows AS r
          WHERE r.dataset_id = d.id AND r.row_id = (a.anchor->>'rowId')::uuid)
        WHEN EXISTS (
          SELECT 1 FROM jsonb_array_elements(d.columns) AS col
          WHERE col->>'id' = a.anchor->>'columnId')
        THEN EXISTS (
          SELECT 1 FROM dataset_rows AS r
          WHERE r.dataset_id = d.id AND r.data -> (a.anchor->>'columnId') = a.anchor->'value')
        ELSE position(a.anchor->>'columnId' IN d.pipeline::text) > 0 END AS found
      FROM annotations AS a
      JOIN charts AS c ON c.id = a.chart_id
      JOIN datasets AS d ON d.id = c.dataset_id
      WHERE a.chart_id = ${chartId}::uuid AND a.anchor->>'kind' IN ('point', 'category')
    )
    UPDATE annotations AS a
    SET orphaned = NOT p.found, version = a.version + 1, updated_at = now(),
      dataset_id = CASE WHEN p.found THEN p.dataset_id ELSE a.dataset_id END
    FROM placed AS p
    WHERE a.id = p.id AND (a.orphaned = p.found OR (p.found AND a.dataset_id <> p.dataset_id))
    RETURNING a.id`;
  if (changed.length === 0) return [];
  const stored = await tx.annotation.findMany({
    where: { id: { in: changed.map((row) => row.id) } },
    orderBy: { number: "asc" },
    select: annotationSelect,
  });
  return stored.map(summaryOf);
}

/** Sends `annotation:updated` for annotations a committed change orphaned, to their charts' rooms. */
export function sendAnnotationsUpdated(io: RealtimeServer, annotations: AnnotationSummary[]): void {
  for (const annotation of annotations) {
    io.to(chartRoom(annotation.chartId)).emit("annotation:updated", { annotation });
  }
}
