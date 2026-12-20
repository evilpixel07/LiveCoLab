import { CHART_CONFIG_SCHEMAS, type DatasetColumn } from "@livecolab/shared";
import type { HeatmapSeriesOption, ScatterSeriesOption } from "echarts/charts";
import type {
  GridComponentOption,
  LegendComponentOption,
  VisualMapComponentOption,
} from "echarts/components";
import type { ComposeOption } from "echarts/core";
import {
  SYMBOLS,
  axisStyle,
  columnFinder,
  combine,
  distinct,
  label,
  numeric,
  schemeColors,
  seriesSplits,
  type ChartData,
  type ChartTheme,
  type MissingMapping,
  type RenderResult,
} from "./common";
import { AXIS_MARGIN, numberAxis } from "./explore";

// Scatter plots and heatmaps (RTV-01, PRD decision D29): a chart's config and rows become an
// ECharts option, or the list of mappings that are still missing.

export type ScatterOption = ComposeOption<
  ScatterSeriesOption | GridComponentOption | LegendComponentOption
>;
export type HeatmapOption = ComposeOption<
  HeatmapSeriesOption | GridComponentOption | VisualMapComponentOption
>;

type ScatterConfig = ReturnType<(typeof CHART_CONFIG_SCHEMAS)["scatter"]["parse"]>;
type HeatmapConfig = ReturnType<(typeof CHART_CONFIG_SCHEMAS)["heatmap"]["parse"]>;

interface Options {
  animation: boolean;
}

/**
 * A scatter plot: one point per row with a number in both the x column and the y column. Each
 * y column is a series, split by the series column's values when one is set; series differ in
 * color and marker shape.
 */
export function renderScatter(
  config: unknown,
  data: ChartData,
  theme: ChartTheme,
  options: Options = { animation: false },
): RenderResult<ScatterOption> {
  const parsed = CHART_CONFIG_SCHEMAS.scatter.safeParse(config);
  const settings: ScatterConfig = parsed.success ? parsed.data : {};
  const encoding = settings.encoding ?? {};
  const column = columnFinder(data);
  const xColumn = column(encoding.x);
  const yIds = encoding.y ?? [];
  const yColumns = yIds.map(column);
  const seriesColumn = column(encoding.series);

  const missing: MissingMapping[] = [];
  if (xColumn?.type !== "number") missing.push("numericX");
  if (yIds.length === 0 || yColumns.some((c) => c?.type !== "number")) missing.push("y");
  if (encoding.series !== null && encoding.series !== undefined && seriesColumn === undefined) {
    missing.push("series");
  }
  if (xColumn === undefined || missing.length > 0) return { kind: "empty", missing };
  const values = yColumns as DatasetColumn[];

  const rows = data.rows;
  const seriesOf = (row: (typeof rows)[number]) =>
    seriesColumn === undefined ? null : label(row.data[seriesColumn.id]);
  const splits =
    seriesColumn === undefined
      ? [{ split: null, place: 0, places: 1 }]
      : seriesSplits(data, seriesOf);
  const colors = schemeColors(theme, settings.colorScheme);
  const legendVisible = settings.legend?.visible !== false;
  const xName = settings.axes?.x?.label || xColumn.name;
  const yName = settings.axes?.y?.label || values.map((y) => y.name).join(", ");
  const series = values.flatMap((y, yIndex) =>
    splits.map(({ split, place, places }) => ({
      place: yIndex * places + place,
      name: split === null ? y.name : values.length > 1 ? `${y.name} · ${split}` : split,
      column: y,
      points: rows.flatMap((row) => {
        if (split !== null && seriesOf(row) !== split) return [];
        const px = numeric(row.data[xColumn.id]);
        const py = numeric(row.data[y.id]);
        return px === null || py === null ? [] : [[px, py] as [number, number]];
      }),
    })),
  );

  const axis = axisStyle(theme);
  const margin = `${AXIS_MARGIN * 100}%`;
  const option: ScatterOption = {
    animation: options.animation,
    textStyle: { fontFamily: theme.font, color: theme.text },
    legend: {
      show: legendVisible,
      type: "scroll",
      top: 0,
      textStyle: axis.axisLabel,
      pageTextStyle: axis.axisLabel,
    },
    grid: { left: 64, right: 24, top: legendVisible ? 48 : 24, bottom: 56 },
    // Fitted to the data with a margin, so points at the extremes are not cut by the axes.
    xAxis: {
      type: "value",
      scale: true,
      boundaryGap: [margin, margin],
      name: xName,
      nameLocation: "middle",
      nameGap: 32,
      splitLine: { lineStyle: { color: theme.gridline } },
      ...axis,
    },
    yAxis: {
      type: "value",
      scale: true,
      boundaryGap: [margin, margin],
      name: yName,
      nameLocation: "middle",
      nameGap: 48,
      splitLine: { lineStyle: { color: theme.gridline } },
      ...axis,
    },
    series: series.map(({ name, points, place: index }) => ({
      type: "scatter",
      name,
      data: points,
      symbol: SYMBOLS[index % SYMBOLS.length],
      symbolSize: 10,
      itemStyle: { color: colors[index % colors.length] ?? theme.text },
    })),
  };
  return {
    kind: "chart",
    option,
    label: `Scatter plot of ${yName} by ${xName}`,
    exploration: {
      zoomAxes: ([0, 1] as const).map((index) =>
        numberAxis(
          index === 0 ? "x" : "y",
          series.flatMap(({ points }) => points.map((point) => point[index])),
        ),
      ),
      describe: (seriesIndex, dataIndex) => {
        const plotted = series[seriesIndex];
        const point = plotted?.points[dataIndex];
        if (plotted === undefined || point === undefined) return null;
        return {
          title: plotted.name,
          values: [
            { name: xColumn.name, value: point[0], unit: xColumn.unit },
            { name: plotted.column.name, value: point[1], unit: plotted.column.unit },
          ],
        };
      },
    },
  };
}

/**
 * `#rrggbb` mixed toward `to` by `amount` (0 keeps `from`, 1 gives `to`). Both colors must be
 * `#rrggbb`; the theme reader normalizes the tokens to that form.
 */
export function mix(from: string, to: string, amount: number): string {
  const channels = (hex: string) =>
    [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) || 0);
  const a = channels(from);
  const b = channels(to);
  return `#${a
    .map((value, index) => Math.round(value + ((b[index] ?? 0) - value) * amount))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("")}`;
}

/** A scale end label: at most two decimals, no trailing zeros. */
function rangeLabel(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * A heatmap: one cell per x and y category pair, colored by the value column. Categories are
 * the distinct x and y values in order of first appearance. Rows that share a cell are
 * combined by the aggregation; with `none` the cell shows the first row's value. The color
 * scale is sequential, from a light tint of the scheme's color to the color itself, or
 * diverging around `heatmap.midpoint` (0 when unset), from the third palette color through the
 * surface color to the scheme's color, centered on the midpoint. Both ends are labeled.
 */
export function renderHeatmap(
  config: unknown,
  data: ChartData,
  theme: ChartTheme,
  options: Options = { animation: false },
): RenderResult<HeatmapOption> {
  const parsed = CHART_CONFIG_SCHEMAS.heatmap.safeParse(config);
  const settings: HeatmapConfig = parsed.success ? parsed.data : {};
  const encoding = settings.encoding ?? {};
  const column = columnFinder(data);
  const xColumn = column(encoding.x);
  const yColumn = column(encoding.y?.[0]);
  const valueColumn = column(encoding.value);

  const missing: MissingMapping[] = [];
  if (xColumn === undefined) missing.push("x");
  if (yColumn === undefined) missing.push("category");
  if (valueColumn?.type !== "number") missing.push("value");
  if (xColumn === undefined || yColumn === undefined || valueColumn === undefined) {
    return { kind: "empty", missing };
  }
  if (missing.length > 0) return { kind: "empty", missing };

  const rows = data.rows;
  const xOf = (row: (typeof rows)[number]) => label(row.data[xColumn.id]);
  const yOf = (row: (typeof rows)[number]) => label(row.data[yColumn.id]);
  const xCategories = distinct(rows.map(xOf));
  const yCategories = distinct(rows.map(yOf));
  const aggregate = encoding.aggregate ?? "none";
  const cells = yCategories.flatMap((y, yIndex) =>
    xCategories.flatMap((x, xIndex) => {
      const inCell = rows.filter((row) => xOf(row) === x && yOf(row) === y);
      const numbers = inCell
        .map((row) => numeric(row.data[valueColumn.id]))
        .filter((value): value is number => value !== null);
      const value = aggregate === "none" ? (numbers[0] ?? null) : combine(numbers, aggregate);
      return value === null ? [] : [[xIndex, yIndex, value] as [number, number, number]];
    }),
  );

  const found = cells.map(([, , value]) => value);
  let min = found.length === 0 ? 0 : Math.min(...found);
  let max = found.length === 0 ? 1 : Math.max(...found);
  const colors = schemeColors(theme, settings.colorScheme);
  const high = colors[0] ?? theme.text;
  const diverging = settings.heatmap?.scale === "diverging";
  let inRange: string[];
  if (diverging) {
    const midpoint = settings.heatmap?.midpoint ?? 0;
    const reach = Math.max(Math.abs(max - midpoint), Math.abs(min - midpoint)) || 1;
    min = midpoint - reach;
    max = midpoint + reach;
    inRange = [colors[2] ?? high, theme.surface, high];
  } else {
    if (min === max) max = min + 1;
    inRange = [mix(high, theme.surface, 0.85), high];
  }

  const axis = axisStyle(theme);
  const xName = settings.axes?.x?.label || xColumn.name;
  const yName = settings.axes?.y?.label || yColumn.name;
  const option: HeatmapOption = {
    animation: options.animation,
    textStyle: { fontFamily: theme.font, color: theme.text },
    grid: { left: 96, right: 24, top: 24, bottom: 104 },
    xAxis: {
      type: "category",
      data: xCategories,
      name: xName,
      nameLocation: "middle",
      nameGap: 32,
      ...axis,
    },
    yAxis: {
      type: "category",
      data: yCategories,
      name: yName,
      nameLocation: "middle",
      nameGap: 72,
      ...axis,
    },
    visualMap: {
      type: "continuous",
      dimension: 2,
      min,
      max,
      calculable: false,
      orient: "horizontal",
      left: "center",
      bottom: 0,
      text: [rangeLabel(max), rangeLabel(min)],
      textStyle: axis.axisLabel,
      inRange: { color: inRange },
    },
    series: [
      {
        type: "heatmap",
        name: valueColumn.name,
        data: cells,
        itemStyle: { borderColor: theme.surface, borderWidth: 2 },
      },
    ],
  };
  const scale = diverging ? "diverging" : "sequential";
  return {
    kind: "chart",
    option,
    label: `Heatmap of ${valueColumn.name} by ${xName} and ${yName}, ${scale} scale from ${rangeLabel(min)} to ${rangeLabel(max)}`,
    exploration: {
      zoomAxes: (
        [
          ["x", xCategories],
          ["y", yCategories],
        ] as const
      ).map(([axis, names]) => ({
        axis,
        kind: "category",
        categories: names.map((name) => ({ id: name, label: name })),
      })),
      describe: (_seriesIndex, dataIndex) => {
        const cell = cells[dataIndex];
        if (cell === undefined) return null;
        const [x, y, value] = cell;
        return {
          title: `${xCategories[x] ?? ""} · ${yCategories[y] ?? ""}`,
          values: [
            {
              name: valueColumn.name,
              value,
              unit: aggregate === "count" ? undefined : valueColumn.unit,
            },
          ],
        };
      },
    },
  };
}
