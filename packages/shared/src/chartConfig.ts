import { z } from "zod";
import { CELL_TEXT_MAX_LENGTH, CHART_TYPES, chartTitleSchema, type ChartType } from "./charts.js";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// The chart config schema (ARCHITECTURE.md section 4.1, PRD decision D27): what `charts.config`
// may hold for each chart type, the `setField` paths that change it with a value schema for each,
// and what a type switch keeps or clears. The title and type are stored in their own columns,
// not in the config. Every key is optional; a renderer uses the default given beside it.

/** Axis labels: at most 80 characters; empty clears the label. */
export const axisLabelSchema = z.string().max(80).refine(isSavable, UNSAVABLE_TEXT);

/**
 * Color schemes: the DESIGN.md series palette in its order (`default`), or one of its colors on
 * its own. A heatmap uses the scheme's first color for its sequential scale. Default `default`.
 */
export const COLOR_SCHEMES = ["default", "indigo", "teal", "orange", "raspberry", "blue"] as const;
export const colorSchemeSchema = z.enum(COLOR_SCHEMES);

/** A dataset column, by its stable server-assigned ID. */
export const columnIdSchema = z.uuid();

/** Most value columns one chart plots (PROPOSAL). */
export const MAX_Y_COLUMNS = 10;

/** Distinct column IDs, at most `max`; empty means none chosen yet. */
function columnListSchema(max: number) {
  return z
    .array(columnIdSchema)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, { error: "Choose each field once." });
}

/** The value columns (`encoding.y`). */
const yColumnsSchema = columnListSchema(MAX_Y_COLUMNS);

/** How rows that share an x value (and series, or heatmap cell) combine. Default `none`. */
export const AGGREGATES = ["none", "sum", "avg", "min", "max", "count"] as const;
const aggregateSchema = z.enum(AGGREGATES);

/**
 * Heatmap color scales (DESIGN.md): sequential light to deep, or diverging around `midpoint`
 * (0 when no midpoint is set). Default `sequential`.
 */
export const HEATMAP_SCALES = ["sequential", "diverging"] as const;

/** Most shared filters one chart holds (PROPOSAL). */
export const MAX_SHARED_FILTERS = 20;

/** Most values one `in` filter lists (PROPOSAL). */
export const MAX_FILTER_VALUES = 100;

const filterTextSchema = z.string().max(CELL_TEXT_MAX_LENGTH).refine(isSavable, UNSAVABLE_TEXT);
const filterScalarSchema = z.union([filterTextSchema, z.number(), z.boolean()]);
/** A bound for ordered comparisons: a number, or text such as an ISO 8601 date. */
const filterBoundSchema = z.union([filterTextSchema, z.number()]);

/**
 * A filter condition on one column: the operators of the pipeline's `filter` step and of shared
 * filters (ARCHITECTURE.md section 11.2). Shared filters apply after the pipeline, all together;
 * `matchesFilter` in `transform.ts` decides whether a cell matches.
 */
export const filterConditionSchema = z.union([
  z.strictObject({
    columnId: columnIdSchema,
    op: z.enum(["eq", "neq"]),
    value: filterScalarSchema,
  }),
  z.strictObject({
    columnId: columnIdSchema,
    op: z.enum(["gt", "gte", "lt", "lte"]),
    value: filterBoundSchema,
  }),
  z.strictObject({
    columnId: columnIdSchema,
    op: z.literal("between"),
    value: z.tuple([filterBoundSchema, filterBoundSchema]),
  }),
  z.strictObject({
    columnId: columnIdSchema,
    op: z.literal("contains"),
    value: filterTextSchema.min(1),
  }),
  z.strictObject({
    columnId: columnIdSchema,
    op: z.literal("in"),
    value: z.array(filterScalarSchema).min(1).max(MAX_FILTER_VALUES),
  }),
  z.strictObject({ columnId: columnIdSchema, op: z.literal("isEmpty") }),
]);
export type FilterCondition = z.infer<typeof filterConditionSchema>;
const sharedFiltersSchema = z.array(filterConditionSchema).max(MAX_SHARED_FILTERS);

/** Comparison layouts: one chart with both datasets, or two charts side by side on one scale. */
export const COMPARISON_LAYOUTS = ["overlay", "side-by-side"] as const;

/**
 * A comparison with a second dataset in the same workspace (EXP-04): the columns that join the
 * two, which become the x axis, the comparison dataset's value columns, and the layout. The
 * dataset is authorized when the comparison is saved and whenever its rows are read, never by
 * this schema.
 */
const comparisonShape = {
  datasetId: z.uuid(),
  joinColumnId: columnIdSchema,
  comparisonJoinColumnId: columnIdSchema,
  y: yColumnsSchema,
  layout: z.enum(COMPARISON_LAYOUTS),
};
const comparisonSchema = z.strictObject(comparisonShape);

/**
 * Two heatmaps cannot overlay, so they are side by side. `y` holds the one value column, and
 * `category` is the comparison dataset's y axis.
 */
const heatmapComparisonSchema = z.strictObject({
  ...comparisonShape,
  y: columnListSchema(1),
  category: columnIdSchema.nullable().optional(),
  layout: z.literal("side-by-side"),
});

export type Comparison = z.infer<typeof comparisonSchema> & { category?: string | null };

/** Settings every chart type has. */
const commonConfig = {
  axes: z
    .strictObject({
      x: z.strictObject({ label: axisLabelSchema.optional() }).optional(),
      y: z.strictObject({ label: axisLabelSchema.optional() }).optional(),
    })
    .optional(),
  colorScheme: colorSchemeSchema.optional(),
  /** Default: visible. */
  legend: z.strictObject({ visible: z.boolean().optional() }).optional(),
  filters: z.strictObject({ shared: sharedFiltersSchema.optional() }).optional(),
};

/** A column mapping; null or absent means it still has to be chosen. */
const mappingSchema = columnIdSchema.nullable().optional();

/** Bar and line charts: x categories, one or more value columns, an optional series split. */
const seriesChartConfig = {
  ...commonConfig,
  encoding: z
    .strictObject({
      x: mappingSchema,
      y: yColumnsSchema.optional(),
      series: mappingSchema,
      aggregate: aggregateSchema.optional(),
    })
    .optional(),
  comparison: comparisonSchema.nullable().optional(),
};

/** Bar charts: grouped by default, or stacked. */
const barChartConfigSchema = z.strictObject({
  ...seriesChartConfig,
  bar: z.strictObject({ stacked: z.boolean().optional() }).optional(),
});

const lineChartConfigSchema = z.strictObject(seriesChartConfig);

/** Scatter plots: numeric x and y, one point per row, so no aggregation. */
const scatterChartConfigSchema = z.strictObject({
  ...commonConfig,
  encoding: z
    .strictObject({ x: mappingSchema, y: yColumnsSchema.optional(), series: mappingSchema })
    .optional(),
  comparison: comparisonSchema.nullable().optional(),
});

/**
 * Heatmaps: x and y categories (one y column), a value column, and its color scale. No series.
 */
const heatmapChartConfigSchema = z.strictObject({
  ...commonConfig,
  encoding: z
    .strictObject({
      x: mappingSchema,
      y: columnListSchema(1).optional(),
      value: mappingSchema,
      aggregate: aggregateSchema.optional(),
    })
    .optional(),
  heatmap: z
    .strictObject({
      scale: z.enum(HEATMAP_SCALES).optional(),
      midpoint: z.number().nullable().optional(),
    })
    .optional(),
  comparison: heatmapComparisonSchema.nullable().optional(),
});

/** The config schema for each chart type; a config with a setting its type lacks is invalid. */
export const CHART_CONFIG_SCHEMAS = {
  bar: barChartConfigSchema,
  line: lineChartConfigSchema,
  scatter: scatterChartConfigSchema,
  heatmap: heatmapChartConfigSchema,
} as const satisfies Record<ChartType, z.ZodType>;

/**
 * The `setField` allowlist: each path a client may set, with the schema its value must match.
 * After the value is set, the whole config must still match its chart type's schema.
 */
export const SET_FIELD_SCHEMAS = {
  title: chartTitleSchema,
  type: z.enum(CHART_TYPES),
  "axes.x.label": axisLabelSchema,
  "axes.y.label": axisLabelSchema,
  "encoding.x": columnIdSchema.nullable(),
  "encoding.y": yColumnsSchema,
  "encoding.series": columnIdSchema.nullable(),
  "encoding.aggregate": aggregateSchema,
  "encoding.value": columnIdSchema.nullable(),
  colorScheme: colorSchemeSchema,
  "bar.stacked": z.boolean(),
  "heatmap.scale": z.enum(HEATMAP_SCALES),
  "heatmap.midpoint": z.number().nullable(),
  "legend.visible": z.boolean(),
  "filters.shared": sharedFiltersSchema,
  comparison: z.union([comparisonSchema, heatmapComparisonSchema]).nullable(),
} as const;

/** The chart settings `setField` may change. */
export type SetFieldPath = keyof typeof SET_FIELD_SCHEMAS;

/** Whether `config` is a valid config for a chart of `type`. */
export function isValidChartConfig(type: ChartType, config: unknown): boolean {
  return CHART_CONFIG_SCHEMAS[type].safeParse(config).success;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The config after a switch to `type` (AC-RTV-02-2). It depends only on the config, so the
 * server and every client get the same result from the same operation. Mappings the new type
 * also has are kept, even when their column type does not suit it: the renderer and inspector
 * treat those as missing. Settings the new type lacks are removed: `encoding.value` and
 * `heatmap` outside heatmaps, `bar` (stacking) outside bar charts, `encoding.series` in
 * heatmaps, and `encoding.aggregate` in scatter plots. A heatmap keeps only the first y
 * column; a comparison becomes side by side with its first value column, and loses the y
 * category again outside heatmaps.
 */
export function switchChartType(
  config: Readonly<Record<string, unknown>>,
  type: ChartType,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...config };
  if (type !== "heatmap") delete next.heatmap;
  if (type !== "bar") delete next.bar;
  if (isObject(config.encoding)) {
    const encoding: Record<string, unknown> = { ...config.encoding };
    if (type === "heatmap") {
      delete encoding.series;
      if (Array.isArray(encoding.y)) encoding.y = encoding.y.slice(0, 1);
    } else {
      delete encoding.value;
    }
    if (type === "scatter") delete encoding.aggregate;
    next.encoding = encoding;
  }
  const { comparison } = config;
  if (isObject(comparison)) {
    if (type !== "heatmap" && "category" in comparison) {
      const rest = { ...comparison };
      delete rest.category;
      next.comparison = rest;
    }
    const y = Array.isArray(comparison.y) ? comparison.y : [];
    if (type === "heatmap" && (comparison.layout === "overlay" || y.length > 1)) {
      next.comparison = { ...comparison, y: y.slice(0, 1), layout: "side-by-side" };
    }
  }
  return next;
}
