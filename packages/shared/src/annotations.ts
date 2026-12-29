import { z } from "zod";
import { CELL_TEXT_MAX_LENGTH } from "./charts.js";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// Annotations and their comment threads (EXP-05, ARCHITECTURE.md sections 8 and 10, PRD D54).
// An annotation marks one point or a region of a chart and starts a thread with its first
// comment. Both the HTTP routes and the socket events use these schemas.

/** Longest comment, in characters, after trimming (PROPOSAL). */
export const COMMENT_MAX_LENGTH = 2000;
/** Most annotations one chart may hold, deleted ones not counted (PROPOSAL). */
export const MAX_ANNOTATIONS_PER_CHART = 1000;
/** Most comments one thread may hold, the first included (PROPOSAL). */
export const MAX_COMMENTS_PER_ANNOTATION = 500;
/** Annotation and comment events per user: `burst` at once, refilled at `perSecond` (PROPOSAL). */
export const ANNOTATION_RATE_LIMIT = { burst: 20, perSecond: 2 } as const;

/**
 * Names the series a point belongs to, built by the client from the chart's settings (the y
 * column, and the series value when the chart is split by series). The server stores it as given.
 */
const seriesKeySchema = z.string().min(1).max(300).refine(isSavable, UNSAVABLE_TEXT);

/** A category or axis value: text, a finite number, or a boolean, never empty. */
const anchorValueSchema = z.union([
  z.string().min(1).max(CELL_TEXT_MAX_LENGTH).refine(isSavable, UNSAVABLE_TEXT),
  z.number(),
  z.boolean(),
]);
export type AnchorValue = z.infer<typeof anchorValueSchema>;

/**
 * Where an annotation points (PRD D54):
 * - `point`: one row's value in one series. The marker follows the row's value; deleting the
 *   row orphans the annotation.
 * - `category`: a point drawn from several rows (an aggregated bar or line), named by its x value
 *   in the column `columnId`. Orphaned once no row of the dataset has that value there.
 * - `region`: a range of the x or y axis, from one value to another. Never orphaned.
 */
export const annotationAnchorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("point"), rowId: z.uuid(), seriesKey: seriesKeySchema }),
  z.strictObject({
    kind: z.literal("category"),
    columnId: z.uuid(),
    value: anchorValueSchema,
    seriesKey: seriesKeySchema,
  }),
  z
    .strictObject({
      kind: z.literal("region"),
      axis: z.enum(["x", "y"]),
      from: anchorValueSchema,
      to: anchorValueSchema,
    })
    .refine((region) => typeof region.from === typeof region.to, {
      message: "from and to must be the same kind of value",
      path: ["to"],
    }),
]);
export type AnnotationAnchor = z.infer<typeof annotationAnchorSchema>;

/** A comment's text: trimmed, never empty. */
export const commentBodySchema = z
  .string()
  .trim()
  .min(1)
  .max(COMMENT_MAX_LENGTH)
  .refine(isSavable, UNSAVABLE_TEXT);

/** Open, or resolved by the author or someone who may resolve it; either may be reopened. */
export const ANNOTATION_STATUSES = ["open", "resolved"] as const;
export type AnnotationStatus = (typeof ANNOTATION_STATUSES)[number];

/** One comment. A deleted one stays in its place with no text or author name (PRD D54). */
export const commentSchema = z.object({
  id: z.uuid(),
  annotationId: z.uuid(),
  /** Its place in the thread, from 1, given by the server in commit order. */
  position: z.int().positive(),
  authorId: z.uuid().nullable(),
  authorName: z.string().nullable(),
  body: z.string().nullable(),
  deleted: z.boolean(),
  edited: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type Comment = z.infer<typeof commentSchema>;

/** An annotation without its thread, as `annotation:updated` sends it. */
export const annotationSummarySchema = z.object({
  id: z.uuid(),
  chartId: z.uuid(),
  /** Numbered per chart from 1, never reused. */
  number: z.int().positive(),
  anchor: annotationAnchorSchema,
  status: z.enum(ANNOTATION_STATUSES),
  /** Its point or category is gone ("Target removed"); kept whether open or resolved. */
  orphaned: z.boolean(),
  /** Advances with every change to `status` or `orphaned`: keep the highest one received. */
  version: z.int().positive(),
  authorId: z.uuid(),
  authorName: z.string(),
  createdAt: z.iso.datetime(),
});
export type AnnotationSummary = z.infer<typeof annotationSummarySchema>;

/** An annotation with its whole thread, in order. */
export const annotationSchema = annotationSummarySchema.extend({
  comments: z.array(commentSchema),
});
export type Annotation = z.infer<typeof annotationSchema>;

/** `GET /api/charts/:id/annotations`: every annotation of the chart, by number. */
export const annotationListResponseSchema = z.object({ annotations: z.array(annotationSchema) });

/** `POST /api/charts/:id/annotations`: where, and the first comment. */
export const annotationCreateBodySchema = z.strictObject({
  anchor: annotationAnchorSchema,
  body: commentBodySchema,
});
export type AnnotationCreateBody = z.infer<typeof annotationCreateBodySchema>;

/** `PATCH /api/annotations/:id`: resolve or reopen. */
export const annotationUpdateBodySchema = z.strictObject({
  status: z.enum(ANNOTATION_STATUSES),
});

/** `POST /api/annotations/:id/comments` and `PATCH /api/comments/:id`. */
export const commentBodyInputSchema = z.strictObject({ body: commentBodySchema });

// Socket events (C→S). Each is answered with an `AnnotationAck`.
export const annotationCreatePayloadSchema = annotationCreateBodySchema.extend({
  chartId: z.uuid(),
});
export const annotationUpdatePayloadSchema = annotationUpdateBodySchema.extend({
  annotationId: z.uuid(),
});
export const annotationDeletePayloadSchema = z.strictObject({ annotationId: z.uuid() });
export const commentCreatePayloadSchema = commentBodyInputSchema.extend({
  annotationId: z.uuid(),
});
export const commentUpdatePayloadSchema = commentBodyInputSchema.extend({ commentId: z.uuid() });
export const commentDeletePayloadSchema = z.strictObject({ commentId: z.uuid() });

/**
 * Why an annotation or comment event was refused: `not_found` also covers a chart the caller may
 * not view, so it never reveals what exists; `limit_reached` a chart or thread that is full.
 */
export type AnnotationErrorCode =
  | "invalid"
  | "not_found"
  | "forbidden"
  | "limit_reached"
  | "rate_limited"
  | "unauthenticated"
  | "unavailable";

export type AnnotationAck<T> = ({ ok: true } & T) | { ok: false; code: AnnotationErrorCode };

// Server events (S→C), to the chart's room only, after commit; never to token viewers.
export interface AnnotationCreatedPayload {
  annotation: Annotation;
}
export interface AnnotationUpdatedPayload {
  annotation: AnnotationSummary;
}
export interface AnnotationDeletedPayload {
  chartId: string;
  annotationId: string;
}
/** `comment:created`, `comment:updated`, and `comment:deleted` (the placeholder left behind). */
export interface CommentPayload {
  chartId: string;
  comment: Comment;
}

/** The server events above, for clients to check what they receive. */
export const annotationCreatedPayloadSchema = z.object({ annotation: annotationSchema });
export const annotationUpdatedPayloadSchema = z.object({ annotation: annotationSummarySchema });
export const annotationDeletedPayloadSchema = z.object({
  chartId: z.uuid(),
  annotationId: z.uuid(),
});
export const commentPayloadSchema = z.object({ chartId: z.uuid(), comment: commentSchema });
