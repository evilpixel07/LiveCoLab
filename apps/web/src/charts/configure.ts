import type { AGGREGATES, COLOR_SCHEMES, ChartType, HEATMAP_SCALES } from "@livecolab/shared";
import type { MissingMapping } from "../render/common";

// What the Configure inspector shows for each chart type (AC-RTV-01-2, PRD D30): the fields
// under Data, Axes, and Appearance, and how a missing mapping is asked for.

export type ConfigureField =
  | "x"
  | "y"
  | "category"
  | "value"
  | "series"
  | "aggregate"
  | "xLabel"
  | "yLabel"
  | "colorScheme"
  | "legend"
  | "stacked"
  | "scale"
  | "midpoint";

export type ConfigureGroup = "Data" | "Axes" | "Appearance";

/**
 * The fields each chart type has, by group, in display order. They match the settings each
 * type's config schema accepts; the midpoint shows only on a diverging scale.
 */
export const CONFIGURE_FIELDS: Record<ChartType, Record<ConfigureGroup, ConfigureField[]>> = {
  bar: {
    Data: ["x", "y", "series", "aggregate"],
    Axes: ["xLabel", "yLabel"],
    Appearance: ["colorScheme", "legend", "stacked"],
  },
  line: {
    Data: ["x", "y", "series", "aggregate"],
    Axes: ["xLabel", "yLabel"],
    Appearance: ["colorScheme", "legend"],
  },
  scatter: {
    Data: ["x", "y", "series"],
    Axes: ["xLabel", "yLabel"],
    Appearance: ["colorScheme", "legend"],
  },
  heatmap: {
    Data: ["x", "category", "value", "aggregate"],
    Axes: ["xLabel", "yLabel"],
    Appearance: ["colorScheme", "scale", "midpoint"],
  },
};

/** What a chart still needs, as words that follow "needs" or "Choose". */
export const MISSING_TEXT: Record<MissingMapping, string> = {
  x: "an x field",
  numericX: "a numeric x field",
  y: "one or more numeric y fields",
  category: "a y field",
  value: "a numeric value field",
  series: "a series field that exists in the data",
};

/** The field that asks for each missing mapping. */
export const MISSING_FIELD: Record<MissingMapping, ConfigureField> = {
  x: "x",
  numericX: "x",
  y: "y",
  category: "category",
  value: "value",
  series: "series",
};

export const AGGREGATE_LABELS = {
  none: "None",
  sum: "Sum",
  avg: "Average",
  min: "Minimum",
  max: "Maximum",
  count: "Count",
} as const satisfies Record<(typeof AGGREGATES)[number], string>;

export const COLOR_SCHEME_LABELS = {
  default: "Default",
  indigo: "Indigo",
  teal: "Teal",
  orange: "Orange",
  raspberry: "Raspberry",
  blue: "Blue",
} as const satisfies Record<(typeof COLOR_SCHEMES)[number], string>;

export const SCALE_LABELS = {
  sequential: "Sequential",
  diverging: "Diverging",
} as const satisfies Record<(typeof HEATMAP_SCALES)[number], string>;

/** The chart settings the inspector reads, from a config that may lack any of them. */
export interface ConfigValues {
  x: string | null;
  y: string[];
  series: string | null;
  value: string | null;
  aggregate: keyof typeof AGGREGATE_LABELS;
  xLabel: string;
  yLabel: string;
  colorScheme: keyof typeof COLOR_SCHEME_LABELS;
  legend: boolean;
  stacked: boolean;
  scale: keyof typeof SCALE_LABELS;
  midpoint: number | null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function oneOf<T extends string>(value: unknown, options: Record<T, string>, fallback: T): T {
  return typeof value === "string" && value in options ? (value as T) : fallback;
}

/** The current settings with the defaults D27 applies when drawing. */
export function configValues(config: Readonly<Record<string, unknown>>): ConfigValues {
  const encoding = record(config.encoding);
  const axes = record(config.axes);
  const heatmap = record(config.heatmap);
  const y = Array.isArray(encoding.y) ? encoding.y.filter((id) => typeof id === "string") : [];
  return {
    x: text(encoding.x),
    y,
    series: text(encoding.series),
    value: text(encoding.value),
    aggregate: oneOf(encoding.aggregate, AGGREGATE_LABELS, "none"),
    xLabel: text(record(axes.x).label) ?? "",
    yLabel: text(record(axes.y).label) ?? "",
    colorScheme: oneOf(config.colorScheme, COLOR_SCHEME_LABELS, "default"),
    legend: record(config.legend).visible !== false,
    stacked: record(config.bar).stacked === true,
    scale: oneOf(heatmap.scale, SCALE_LABELS, "sequential"),
    midpoint: typeof heatmap.midpoint === "number" ? heatmap.midpoint : null,
  };
}

/** The fields to show now: the type's fields, without the midpoint on a sequential scale. */
export function visibleFields(
  type: ChartType,
  values: ConfigValues,
): Record<ConfigureGroup, ConfigureField[]> {
  const fields = CONFIGURE_FIELDS[type];
  return {
    ...fields,
    Appearance: fields.Appearance.filter(
      (field) => field !== "midpoint" || values.scale === "diverging",
    ),
  };
}
