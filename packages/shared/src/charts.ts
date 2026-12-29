import { z } from "zod";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// Charts and the inline Sample data they start with. The chart config schema is in
// chartConfig.ts; the dataset model with imports arrives later.

/** Chart types (ARCHITECTURE.md section 8). */
export const CHART_TYPES = ["bar", "line", "scatter", "heatmap"] as const;
export const chartTypeSchema = z.enum(CHART_TYPES);
export type ChartType = z.infer<typeof chartTypeSchema>;

/** The title a chart gets when the create request names none (PROPOSAL, PRD D20 and D29). */
export const DEFAULT_CHART_TITLES: Readonly<Record<ChartType, string>> = {
  bar: "Monthly visits",
  line: "Monthly visits",
  scatter: "Visits and sign-ups",
  heatmap: "Visits by channel",
};

/** Trimmed, 1 to 80 characters, like workspace names (PROPOSAL, PRD decisions). */
export const chartTitleSchema = z
  .string({ error: "Enter a chart title." })
  .trim()
  .min(1, { error: "Enter a chart title." })
  .max(80, { error: "Use a chart title of at most 80 characters." })
  .refine(isSavable, UNSAVABLE_TEXT);

/** Body of `POST /api/workspaces/:id/charts`. */
export const chartCreateBodySchema = z.strictObject({
  type: z.enum(CHART_TYPES, { error: "Choose a bar, line, scatter, or heatmap chart." }),
  title: chartTitleSchema.optional(),
  /** An existing dataset of the same workspace to bind; without it, new Sample data. */
  datasetId: z.uuid({ error: "Choose a dataset in this workspace." }).optional(),
});

/**
 * `PATCH /api/charts/:id`: switch the chart to another dataset of its workspace. The answer has
 * the chart and its `mappings` the new dataset cannot serve, which need to be redone (D40).
 */
export const chartUpdateBodySchema = z.strictObject({
  datasetId: z.uuid({ error: "Choose a dataset in this workspace." }),
});

/** Longest text cell (ARCHITECTURE.md section 11.1). */
export const CELL_TEXT_MAX_LENGTH = 1000;

/** Most rows in one dataset, as for imports (PROPOSAL, PRD AC-DATA-04-1); `insertRow` stops here. */
export const MAX_DATASET_ROWS = 50_000;

/** The name of the dataset a new chart is created with. */
export const SAMPLE_DATASET_NAME = "Sample data";

/**
 * The Sample data (TEST_PLAN.md section 2), in row order, with sign-ups per month for scatter
 * plots (PROPOSAL, PRD D29).
 */
export const SAMPLE_DATA: readonly { month: string; visits: number; signups: number }[] = [
  { month: "January", visits: 120, signups: 12 },
  { month: "February", visits: 145, signups: 18 },
  { month: "March", visits: 170, signups: 21 },
  { month: "April", visits: 155, signups: 17 },
];

/**
 * The Sample data's visits split by channel, for heatmaps (PROPOSAL, PRD D29). Each month's
 * channels add up to its Sample data visits.
 */
export const SAMPLE_CHANNEL_DATA: readonly { month: string; channel: string; visits: number }[] =
  SAMPLE_DATA.flatMap(({ month, visits }) => {
    const web = Math.round(visits * 0.6);
    return [
      { month, channel: "Web", visits: web },
      { month, channel: "Mobile", visits: visits - web },
    ];
  });

/** A chart in the workspace overview list. */
export const chartSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  type: chartTypeSchema,
  dataset: z.object({ id: z.string(), name: z.string() }),
  updatedAt: z.string(),
});
export type ChartSummary = z.infer<typeof chartSummarySchema>;

/** Response of `POST /api/workspaces/:id/charts`. */
export const chartCreatedResponseSchema = z.object({ chart: chartSummarySchema });

/** Response of `GET /api/workspaces/:id/charts`: the charts the caller may view. */
export const chartListResponseSchema = z.object({ charts: z.array(chartSummarySchema) });
