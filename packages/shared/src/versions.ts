import { z } from "zod";
import { chartTypeSchema } from "./charts.js";
import { chartComparisonResponseSchema, chartSnapshotPayloadSchema } from "./realtime.js";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// Version history (COL-03, ARCHITECTURE.md section 12, PRD D58): checkpoints of a chart's settings
// and exact data, numbered from 1 per chart.

/**
 * `auto`: after a pause or many changes, and the chart's first version; `named`: saved by an
 * editor; `forced`: before its data is replaced or switched, or a restore; `restore`: the result
 * of a restore.
 */
export const VERSION_KINDS = ["auto", "named", "forced", "restore"] as const;
export type VersionKind = (typeof VERSION_KINDS)[number];

/** What changed since the version before. */
export const versionSummarySchema = z.object({
  /**
   * Set on a chart's first version: its state when it was `created`, or the state an `existing`
   * chart had when version history first recorded it.
   */
  start: z.enum(["created", "existing"]).nullable(),
  /** Settings whose value differs: `title`, `type`, or a config path such as `encoding.x`. */
  settings: z.array(z.string()),
  /**
   * The data was replaced by an `import` or `refresh`, the chart moved to another dataset, or a
   * `restore` brought older data back.
   */
  data: z.enum(["import", "refresh", "switch", "restore"]).nullable(),
  /** The dataset's transformation steps differ. */
  steps: z.boolean(),
  cellsChanged: z.int().nonnegative(),
  rowsAdded: z.int().nonnegative(),
  rowsRemoved: z.int().nonnegative(),
});
export type VersionSummary = z.infer<typeof versionSummarySchema>;

/** `chart:version_created`, to the chart's room after commit. */
export const versionCreatedPayloadSchema = z.object({
  chartId: z.string(),
  version: z.int().positive(),
  kind: z.enum(VERSION_KINDS),
  label: z.string().nullable(),
});
export type VersionCreatedPayload = z.infer<typeof versionCreatedPayloadSchema>;

/** Longest name of a version, as for chart titles (PROPOSAL, PRD D59). */
export const VERSION_LABEL_MAX_LENGTH = 80;

/** Body of `POST /api/charts/:id/versions`: saves the chart as it is now under a name. */
export const versionSaveBodySchema = z.strictObject({
  label: z
    .string({ error: "Enter a name for this version." })
    .trim()
    .min(1, { error: "Enter a name for this version." })
    .max(VERSION_LABEL_MAX_LENGTH, {
      error: `Use a name of at most ${VERSION_LABEL_MAX_LENGTH} characters.`,
    })
    .refine(isSavable, UNSAVABLE_TEXT),
});

/** Versions in one answer of the History list (PROPOSAL, PRD D59). */
export const VERSION_PAGE = 50;

/** Query of `GET /api/charts/:id/versions`: the page of versions older than `before`. */
export const versionListQuerySchema = z.strictObject({
  before: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
});

/** Someone named in the history; `name` is null when their account no longer exists. */
const versionPersonSchema = z.object({ id: z.string(), name: z.string().nullable() });

/** A version as History lists it. Versions never change once saved. */
export const versionEntrySchema = z.object({
  number: z.int().positive(),
  kind: z.enum(VERSION_KINDS),
  label: z.string().nullable(),
  createdAt: z.string(),
  /** Who saved a `named` version or made a `restore`; null for those the server saves by itself. */
  savedBy: versionPersonSchema.nullable(),
  /** Who made the changes since the version before. */
  authors: z.array(versionPersonSchema),
  summary: versionSummarySchema,
  restoredFromVersion: z.int().positive().nullable(),
});
export type VersionEntry = z.infer<typeof versionEntrySchema>;

/** Newest first; numbers have no gaps, so older ones follow unless the last one is 1. */
export const versionListResponseSchema = z.object({ versions: z.array(versionEntrySchema) });

export const versionSavedResponseSchema = z.object({ version: versionEntrySchema });

/** Body of `POST /api/charts/:id/versions/:n/restore`: a restore has no options (D1). */
export const versionRestoreBodySchema = z.strictObject({});

/**
 * `GET /api/charts/:id/versions/:n/restore`: what a restore would do with the data now, for its
 * confirmation. The restore decides again when it runs.
 */
export const restorePlanSchema = z.object({
  /**
   * `keep`: the version's dataset still has this data; `replace`: the older data goes back into
   * the dataset, which no other chart uses; `copy`: it goes into a new dataset for this chart only.
   */
  data: z.enum(["keep", "replace", "copy"]),
  datasetName: z.string(),
  /** Fetched from a public source, so it is never written: a refresh would undo the restore. */
  publicSource: z.boolean(),
  /** The other charts that use the dataset and stay as they are, as far as the caller sees them. */
  otherCharts: z.array(z.object({ id: z.string(), title: z.string() })),
  hiddenCharts: z.int().nonnegative(),
});
export type RestorePlan = z.infer<typeof restorePlanSchema>;

/**
 * `chart:restored`, to the chart's room after commit. Clients join again for the new state, which
 * each gets with their own level.
 */
export const chartRestoredPayloadSchema = z.object({
  chartId: z.string(),
  /** The version that was restored. */
  version: z.int().positive(),
  restoredBy: z.object({ id: z.string(), name: z.string() }),
});
export type ChartRestoredPayload = z.infer<typeof chartRestoredPayloadSchema>;

/**
 * `GET /api/charts/:id/versions/:n`: the chart as the version saved it, for a read-only preview.
 * The dataset it compares with is not part of a version, so `comparison` is as it is now (D58).
 */
export const versionPreviewResponseSchema = z.object({
  version: versionEntrySchema,
  chart: z.object({
    title: z.string(),
    type: chartTypeSchema,
    dataset: z.object({ id: z.string(), name: z.string() }),
  }),
  ...chartSnapshotPayloadSchema.pick({
    config: true,
    columns: true,
    rows: true,
    pipeline: true,
    output: true,
  }).shape,
  comparison: chartComparisonResponseSchema.shape.comparison,
});
export type VersionPreview = z.infer<typeof versionPreviewResponseSchema>;
