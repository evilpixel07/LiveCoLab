import type { CellValue, DatasetColumn } from "@livecolab/shared";
import type { AnnotationPlaces } from "./annotations";
import type { Exploration } from "./explore";

// What every chart renderer shares (PRD D28 and D29): the theme from the design tokens, the
// data shape, missing-mapping names, and small helpers for labels, numbers, and aggregation.

/** Colors and type from the design tokens, resolved by the caller. */
export interface ChartTheme {
  /** The series palette in DESIGN.md order: indigo, teal, orange, raspberry, blue. */
  palette: readonly string[];
  /** Axis labels, names, and legend text (`text-muted`). */
  text: string;
  /** Gridlines and axis lines (`border`). */
  gridline: string;
  /** The chart background (`surface`); the light end and middle of heatmap scales. */
  surface: string;
  font: string;
}

/** The DESIGN.md series colors, in palette order; `default` starts with the first. */
export const SERIES_COLORS = ["indigo", "teal", "orange", "raspberry", "blue"] as const;

/** A second dataset drawn with the chart's own (EXP-04); its fields were checked already. */
export interface ComparisonLayer {
  /** What to call the chart's own dataset and the other one; never the same. */
  names: readonly [own: string, other: string];
  layout: "overlay" | "side-by-side";
  /** The match field in each dataset: the x axis of both. */
  join: DatasetColumn;
  otherJoin: DatasetColumn;
  /** The other dataset's value columns. */
  y: readonly DatasetColumn[];
  /** The other dataset's y axis, for a heatmap. */
  category?: DatasetColumn | undefined;
  rows: ChartData["rows"];
}

export interface ChartData {
  columns: readonly DatasetColumn[];
  rows: readonly { id: string; data: Readonly<Record<string, CellValue>> }[];
  /** The rows before any filter, when some are hidden: a series keeps its color and marker. */
  allRows?: ChartData["rows"];
  comparison?: ComparisonLayer | undefined;
}

/**
 * A mapping the chart needs before it can be drawn: `x` and `y` are the bar and line
 * mappings; `numericX`, `category`, and `value` are the scatter and heatmap ones.
 */
export type MissingMapping = "x" | "numericX" | "y" | "category" | "value" | "series";

/** A table cell: text, a number with its unit, or nothing. */
export type TableCell = string | { value: number; unit?: string | undefined } | null;

/**
 * What a chart plots, as a table (EXP-06, D53): one row per category, point, or cell, with the
 * values after aggregation and filters, exactly as the tooltips give them.
 */
export interface ChartTable {
  caption: string;
  columns: readonly { name: string; numeric: boolean }[];
  rows: readonly (readonly TableCell[])[];
}

interface Drawn<Option> {
  option: Option;
  label: string;
  exploration: Exploration;
  /** The chart's own values, then a comparison's in a table of its own. */
  tables: readonly ChartTable[];
  /** Where annotations go; only on the chart's own drawing, never a compared dataset's. */
  places?: AnnotationPlaces;
}

/**
 * How the two heatmaps of a comparison color their values: one scale when they show the same
 * measure in the same units, else one each, labeled with its measure (D52).
 */
export interface ColorScales {
  shared: boolean;
  measures: readonly [own: string, other: string];
}

export type RenderResult<Option> =
  | { kind: "empty"; missing: MissingMapping[] }
  /**
   * `beside` is the comparison dataset's own chart when side by side: on the same axes, and on
   * the same color scale when `colorScales` says so.
   */
  | ({ kind: "chart"; beside?: Drawn<Option>; colorScales?: ColorScales } & Drawn<Option>);

/** Shown for an empty category or series value. */
export const BLANK_LABEL = "(blank)";

export function label(value: CellValue | undefined): string {
  if (value === null || value === undefined || value === "") return BLANK_LABEL;
  return String(value);
}

export function numeric(value: CellValue | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export type Aggregate = "none" | "sum" | "avg" | "min" | "max" | "count";

export function combine(
  values: readonly number[],
  aggregate: Exclude<Aggregate, "none">,
): number | null {
  if (aggregate === "count") return values.length;
  if (values.length === 0) return null;
  switch (aggregate) {
    case "sum":
      return values.reduce((total, value) => total + value, 0);
    case "avg":
      return values.reduce((total, value) => total + value, 0) / values.length;
    case "min":
      return Math.min(...values);
    case "max":
      return Math.max(...values);
  }
}

/** The palette starting at the scheme's color, so each series keeps one stable color. */
export function schemeColors(theme: ChartTheme, scheme: string | undefined): readonly string[] {
  const start = SERIES_COLORS.indexOf(scheme as (typeof SERIES_COLORS)[number]);
  if (start <= 0) return theme.palette;
  return [...theme.palette.slice(start), ...theme.palette.slice(0, start)];
}

export function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * The series a split makes, each with its place among those of the unfiltered data, which picks
 * its color, marker, and line style.
 */
export function seriesSplits(
  { rows, allRows }: ChartData,
  seriesOf: (row: ChartData["rows"][number]) => string | null,
): { split: string | null; place: number; places: number }[] {
  const present = new Set(rows.map(seriesOf));
  const all = [...new Set((allRows ?? rows).map(seriesOf))];
  return all.flatMap((split, place) =>
    present.has(split) ? [{ split, place, places: all.length }] : [],
  );
}

/** A table caption: what is shown, and whose data it is while comparing. */
export function tableCaption(
  text: string,
  comparison: ComparisonLayer | undefined,
  side: 0 | 1,
): string {
  return comparison === undefined ? text : `${text}, ${comparison.names[side]}`;
}

/** The label of a chart that shows two datasets, or one of two charts side by side. */
export function comparedLabel(
  text: string,
  comparison: ComparisonLayer | undefined,
  side: 0 | 1 = 0,
): string {
  if (comparison === undefined) return text;
  const { names, layout } = comparison;
  return layout === "overlay"
    ? `${text}, comparing ${names[0]} with ${names[1]}`
    : `${text}, ${names[side]}`;
}

/** Looks a column up by ID; undefined when unset or not in the data. */
export function columnFinder(data: ChartData) {
  return (id: string | null | undefined): DatasetColumn | undefined =>
    id === null || id === undefined ? undefined : data.columns.find((c) => c.id === id);
}

/** Marker shapes, cycled per series so series differ in more than color. */
export const SYMBOLS = ["circle", "rect", "triangle", "diamond", "roundRect"] as const;

/** Axis styling from the theme: muted text, light lines. */
export function axisStyle(theme: ChartTheme) {
  const text = { color: theme.text };
  return {
    axisLine: { lineStyle: { color: theme.gridline } },
    axisLabel: text,
    nameTextStyle: text,
  };
}
