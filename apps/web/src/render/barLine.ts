import { CHART_CONFIG_SCHEMAS, type CellValue, type DatasetColumn } from "@livecolab/shared";
import type { BarSeriesOption, LineSeriesOption } from "echarts/charts";
import type { GridComponentOption, LegendComponentOption } from "echarts/components";
import type { ComposeOption } from "echarts/core";

// Bar and line charts (RTV-01, PRD decision D28): a chart's config and rows become an ECharts
// option, or the list of mappings that are still missing. Pure, so the server-free tests can
// compare options from fixtures and the editor redraws from the same function.

export type BarLineOption = ComposeOption<
  BarSeriesOption | LineSeriesOption | GridComponentOption | LegendComponentOption
>;

/** Colors and type from the design tokens, resolved by the caller. */
export interface ChartTheme {
  /** The series palette in DESIGN.md order: indigo, teal, orange, raspberry, blue. */
  palette: readonly string[];
  /** Axis labels, names, and legend text (`text-muted`). */
  text: string;
  /** Gridlines and axis lines (`border`). */
  gridline: string;
  font: string;
}

/** The DESIGN.md series colors, in palette order; `default` starts with the first. */
export const SERIES_COLORS = ["indigo", "teal", "orange", "raspberry", "blue"] as const;

export interface ChartData {
  columns: readonly DatasetColumn[];
  rows: readonly { id: string; data: Readonly<Record<string, CellValue>> }[];
}

/** A mapping the chart needs before it can be drawn. */
export type MissingMapping = "x" | "y" | "series";

export type BarLineResult =
  | { kind: "empty"; missing: MissingMapping[] }
  | { kind: "chart"; option: BarLineOption; label: string };

/** Line styles and marker shapes, cycled per series so series differ in more than color. */
const LINE_DASHES = ["solid", "dashed", "dotted"] as const;
const LINE_SYMBOLS = ["circle", "rect", "triangle", "diamond", "roundRect"] as const;

/** Shown for an empty category or series value. */
export const BLANK_LABEL = "(blank)";

function label(value: CellValue | undefined): string {
  if (value === null || value === undefined || value === "") return BLANK_LABEL;
  return String(value);
}

function numeric(value: CellValue | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A bar chart's config; a line chart's has the same settings without `bar`. */
type BarConfig = ReturnType<(typeof CHART_CONFIG_SCHEMAS)["bar"]["parse"]>;
type Aggregate = NonNullable<NonNullable<BarConfig["encoding"]>["aggregate"]>;

function combine(values: readonly number[], aggregate: Exclude<Aggregate, "none">): number | null {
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
function schemeColors(theme: ChartTheme, scheme: string | undefined): readonly string[] {
  const start = SERIES_COLORS.indexOf(scheme as (typeof SERIES_COLORS)[number]);
  if (start <= 0) return theme.palette;
  return [...theme.palette.slice(start), ...theme.palette.slice(0, start)];
}

function distinct(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * The option for a bar or line chart. Categories are the x values: every row in order when
 * the aggregation is `none`, otherwise each distinct x value once, in order of first
 * appearance. Each y column is a series, split once more by each value of the series column
 * when one is set. Bars are grouped unless `bar.stacked` is on.
 */
export function renderBarLine(
  type: "bar" | "line",
  config: unknown,
  data: ChartData,
  theme: ChartTheme,
  options: { animation: boolean } = { animation: false },
): BarLineResult {
  const parsed = CHART_CONFIG_SCHEMAS[type].safeParse(config);
  const settings: BarConfig = parsed.success ? parsed.data : {};
  const encoding = settings.encoding ?? {};
  const column = (id: string | null | undefined) =>
    id === null || id === undefined ? undefined : data.columns.find((c) => c.id === id);

  const xColumn = column(encoding.x);
  const yIds = encoding.y ?? [];
  const yColumns = yIds.map(column);
  const seriesColumn = column(encoding.series);
  const missing: MissingMapping[] = [];
  if (xColumn === undefined) missing.push("x");
  if (yIds.length === 0 || yColumns.some((c) => c === undefined || c.type !== "number")) {
    missing.push("y");
  }
  if (encoding.series !== null && encoding.series !== undefined && seriesColumn === undefined) {
    missing.push("series");
  }
  if (xColumn === undefined || missing.length > 0) return { kind: "empty", missing };
  const values = yColumns as DatasetColumn[];

  const aggregate: Aggregate = encoding.aggregate ?? "none";
  const rows = data.rows;
  const xOf = (row: (typeof rows)[number]) => label(row.data[xColumn.id]);
  const seriesOf = (row: (typeof rows)[number]) =>
    seriesColumn === undefined ? null : label(row.data[seriesColumn.id]);
  const categories = aggregate === "none" ? rows.map(xOf) : distinct(rows.map(xOf));
  const splits = seriesColumn === undefined ? [null] : distinct(rows.map((r) => seriesOf(r) ?? ""));

  const series = values.flatMap((y) =>
    splits.map((split) => {
      const name = split === null ? y.name : values.length > 1 ? `${y.name} · ${split}` : split;
      const inSplit = (row: (typeof rows)[number]) => split === null || seriesOf(row) === split;
      const points =
        aggregate === "none"
          ? rows.map((row) => (inSplit(row) ? numeric(row.data[y.id]) : null))
          : categories.map((category) =>
              combine(
                rows
                  .filter((row) => xOf(row) === category && inSplit(row))
                  .map((row) => numeric(row.data[y.id]))
                  .filter((value): value is number => value !== null),
                aggregate,
              ),
            );
      return { name, points };
    }),
  );

  const colors = schemeColors(theme, settings.colorScheme);
  const stacked = type === "bar" && settings.bar?.stacked === true;
  const legendVisible = settings.legend?.visible !== false;
  const xName = settings.axes?.x?.label || xColumn.name;
  const yName = settings.axes?.y?.label || values.map((y) => y.name).join(", ");
  const axisText = { color: theme.text };

  const option: BarLineOption = {
    animation: options.animation,
    textStyle: { fontFamily: theme.font, color: theme.text },
    legend: {
      show: legendVisible,
      type: "scroll",
      top: 0,
      textStyle: axisText,
      pageTextStyle: axisText,
    },
    // Line charts put the last x label on the plot's right edge, so they need room for it.
    grid: { left: 64, right: type === "line" ? 48 : 24, top: legendVisible ? 48 : 24, bottom: 56 },
    xAxis: {
      type: "category",
      data: categories,
      name: xName,
      nameLocation: "middle",
      nameGap: 32,
      axisLine: { lineStyle: { color: theme.gridline } },
      axisTick: { alignWithLabel: true, lineStyle: { color: theme.gridline } },
      axisLabel: axisText,
      nameTextStyle: axisText,
      boundaryGap: type === "bar",
    },
    yAxis: {
      type: "value",
      name: yName,
      nameLocation: "middle",
      nameGap: 48,
      splitLine: { lineStyle: { color: theme.gridline } },
      axisLabel: axisText,
      nameTextStyle: axisText,
    },
    series: series.map(({ name, points }, index) => {
      const color = colors[index % colors.length] ?? theme.text;
      if (type === "bar") {
        const bar: BarSeriesOption = {
          type: "bar",
          name,
          data: points,
          itemStyle: { color },
          ...(stacked ? { stack: "total" } : {}),
        };
        // Past the palette, colors repeat; stripes keep the repeated series apart.
        if (index >= colors.length) {
          bar.itemStyle = {
            color,
            decal: { symbol: "rect", dashArrayX: [1, 0], dashArrayY: [2, 4], rotation: -0.8 },
          };
        }
        return bar;
      }
      const line: LineSeriesOption = {
        type: "line",
        name,
        data: points,
        itemStyle: { color },
        lineStyle: { color, width: 2, type: LINE_DASHES[index % LINE_DASHES.length] },
        symbol: LINE_SYMBOLS[index % LINE_SYMBOLS.length],
        symbolSize: 8,
        connectNulls: false,
      };
      return line;
    }),
  };

  const kind = type === "bar" ? (stacked ? "Stacked bar chart" : "Bar chart") : "Line chart";
  return { kind: "chart", option, label: `${kind} of ${yName} by ${xName}` };
}
