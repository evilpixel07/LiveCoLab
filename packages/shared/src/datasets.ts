import { z } from "zod";
import { datasetColumnSchema } from "./realtime.js";

/** Where a dataset came from. `sample` is the Sample data a new chart starts with. */
export const DATASET_SOURCE_TYPES = [
  "sample",
  "upload",
  "open_meteo",
  "frankfurter",
  "copy",
] as const;
export type DatasetSourceType = (typeof DATASET_SOURCE_TYPES)[number];

/** Rows per page of `GET /api/datasets/:id/rows`: 200 by default, at most 1,000 (PROPOSAL, D37). */
export const DATASET_ROWS_PAGE = { default: 200, max: 1000 } as const;

/**
 * Query of `GET /api/datasets/:id/rows`. `cursor` is the `nextCursor` of the previous page.
 * `revision` is the revision of the first page; when the dataset has changed since, the server
 * answers 409 `revision_changed` so the client starts again rather than mixing two revisions.
 */
export const datasetRowsQuerySchema = z.strictObject({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(DATASET_ROWS_PAGE.max)
    .default(DATASET_ROWS_PAGE.default),
  cursor: z.string().min(1).max(512).optional(),
  revision: z.coerce.number().int().min(1).optional(),
});

export type DatasetRowsQuery = z.infer<typeof datasetRowsQuerySchema>;

/** One dataset in `GET /api/workspaces/:id/datasets`, most recently updated first. */
export const datasetSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  sourceType: z.enum(DATASET_SOURCE_TYPES),
  revision: z.number().int(),
  rowCount: z.number().int(),
  columnCount: z.number().int(),
  readOnly: z.boolean(),
  chartCount: z.number().int(),
  updatedAt: z.string(),
});

export type DatasetSummary = z.infer<typeof datasetSummarySchema>;

export const datasetListResponseSchema = z.object({ datasets: z.array(datasetSummarySchema) });

/** `GET /api/datasets/:id`: the dataset without its rows (read them in pages). */
export const datasetResponseSchema = z.object({
  dataset: z.object({
    id: z.string(),
    name: z.string(),
    sourceType: z.enum(DATASET_SOURCE_TYPES),
    revision: z.number().int(),
    rowCount: z.number().int(),
    readOnly: z.boolean(),
    columns: z.array(datasetColumnSchema),
    updatedAt: z.string(),
  }),
});

/** A page of `GET /api/datasets/:id/rows`, rows in order; `nextCursor` is null on the last. */
export const datasetRowsResponseSchema = z.object({
  revision: z.number().int(),
  rows: z.array(z.object({ id: z.string(), data: z.record(z.string(), z.unknown()) })),
  nextCursor: z.string().nullable(),
});
