import { CHART_CONFIG_SCHEMAS, type DatasetColumn } from "@livecolab/shared";
import type { BarSeriesOption, LineSeriesOption } from "echarts/charts";
import type { GridComponentOption, LegendComponentOption } from "echarts/components";
import type { ComposeOption } from "echarts/core";
import {
  SYMBOLS,
  columnFinder,
  combine,
  comparedLabel,
  distinct,
  label,
  numeric,
  schemeColors,
  seriesSplits,
  tableCaption,
  type Aggregate,
  type ChartData,
  type ChartTable,
  type ChartTheme,
  type MissingMapping,
  type RenderResult,
} from "./common";
import {
  anchorValue,
  makePlaces,
  seriesKey,
  type AnnotationPlaces,
  type MarkPlace,
} from "./annotations";
import { alignSlots, isOrdered, sharedAxis, slotsOf } from "./compare";
import { valueText } from "./explore";

// Bar and line charts (RTV-01, PRD decision D28): a chart's config and rows become an ECharts
// option, or the list of mappings that are still missing. Pure, so the server-free tests can
// compare options from fixtures and the editor redraws from the same function.

export type BarLineOption = ComposeOption<
  BarSeriesOption | LineSeriesOption | GridComponentOption | LegendComponentOption
>;

/** Line styles, cycled per series together with the marker shapes. */
const LINE_DASHES = ["solid", "dashed", "dotted"] as const;

/** A bar chart's config; a line chart's has the same settings without `bar`. */
type BarConfig = ReturnType<(typeof CHART_CONFIG_SCHEMAS)["bar"]["parse"]>;

/**
 * The option for a bar or line chart. Categories are the x values: every row in order when
 * the aggregation is `none`, otherwise each distinct x value once, in order of first
 * appearance. Each y column is a series, split once more by each value of the series column
 * when one is set. Bars are grouped unless `bar.stacked` is on.
 *
 * With a comparison, the match field is the x axis, the other dataset's rows take the places of
 * the same values, and its series follow the chart's own in color, marker, and line style; its
 * bars are striped. Both are in one chart, or in two on the same scale.
 */
export function renderBarLine(
  type: "bar" | "line",
  config: unknown,
  data: ChartData,
  theme: ChartTheme,
  options: { animation: boolean } = { animation: false },
): RenderResult<BarLineOption> {
  const parsed = CHART_CONFIG_SCHEMAS[type].safeParse(config);
  const settings: BarConfig = parsed.success ? parsed.data : {};
  const encoding = settings.encoding ?? {};
  const column = columnFinder(data);

  const { comparison } = data;
  const xColumn = comparison?.join ?? column(encoding.x);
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
  const seriesOf = (row: (typeof rows)[number]) =>
    seriesColumn === undefined ? null : label(row.data[seriesColumn.id]);
  const splits =
    seriesColumn === undefined
      ? [{ split: null, place: 0, places: 1 }]
      : seriesSplits(data, seriesOf);

  const each = aggregate === "none";
  const own = slotsOf(rows, xColumn.id, each);
  const other = comparison && slotsOf(comparison.rows, comparison.otherJoin.id, each);
  const slots =
    comparison && other
      ? alignSlots(own.slots, other.slots, isOrdered(comparison.join, comparison.otherJoin))
      : own.slots;
  const categories = slots.map((slot) => slot.label);

  /** The values of one series: a gap where its dataset has nothing for a category. */
  const pointsOf = (
    at: ReturnType<typeof slotsOf>["at"],
    y: DatasetColumn,
    inSeries: (row: (typeof rows)[number]) => boolean,
  ) =>
    slots.map(({ key }) => {
      const here = at.get(key);
      if (here === undefined) return null;
      const numbers = here
        .filter(inSeries)
        .map((row) => numeric(row.data[y.id]))
        .filter((value): value is number => value !== null);
      return aggregate === "none" ? (numbers[0] ?? null) : combine(numbers, aggregate);
    });
  // A count is a number of rows, whatever the column measures.
  const unitOf = (y: DatasetColumn) => (aggregate === "count" ? undefined : y.unit);
  const ofDataset = (name: string, index: 0 | 1) =>
    comparison === undefined ? name : `${name} · ${comparison.names[index]}`;

  const ownSeries = values.flatMap((y, yIndex) =>
    splits.map(({ split, place, places }) => {
      const name = split === null ? y.name : values.length > 1 ? `${y.name} · ${split}` : split;
      return {
        name: ofDataset(name, 0),
        points: pointsOf(own.at, y, (row) => split === null || seriesOf(row) === split),
        unit: unitOf(y),
        place: yIndex * places + place,
        compared: false,
      };
    }),
  );
  const ownPlaces = values.length * (splits[0]?.places ?? 1);
  const otherSeries =
    comparison && other
      ? comparison.y.map((y, index) => ({
          name: ofDataset(y.name, 1),
          points: pointsOf(other.at, y, () => true),
          unit: unitOf(y),
          place: ownPlaces + index,
          compared: true,
        }))
      : [];
  type Series = (typeof ownSeries)[number];

  const colors = schemeColors(theme, settings.colorScheme);
  const stacked = type === "bar" && settings.bar?.stacked === true;
  const legendVisible = settings.legend?.visible !== false;
  const xName = settings.axes?.x?.label || xColumn.name;
  const axisText = { color: theme.text };

  const kind = type === "bar" ? (stacked ? "Stacked bar chart" : "Bar chart") : "Line chart";
  const draw = (
    series: readonly Series[],
    fields: readonly DatasetColumn[],
    side: 0 | 1 = 0,
    scale: ReturnType<typeof sharedAxis> | null = null,
  ) => {
    const yName = settings.axes?.y?.label || distinct(fields.map((y) => y.name)).join(", ");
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
      grid: {
        left: 64,
        right: type === "line" ? 48 : 24,
        top: legendVisible ? 48 : 24,
        bottom: 56,
      },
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
        ...scale,
      },
      series: series.map(({ name, points, place: index, compared }) => {
        const color = colors[index % colors.length] ?? theme.text;
        if (type === "bar") {
          const bar: BarSeriesOption = {
            type: "bar",
            name,
            data: points,
            itemStyle: { color },
            ...(stacked ? { stack: compared ? "comparison" : "total" } : {}),
          };
          // Past the palette, colors repeat; stripes keep the repeated series apart, and the
          // comparison dataset's from the chart's own.
          if (compared || index >= colors.length) {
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
          symbol: SYMBOLS[index % SYMBOLS.length],
          symbolSize: 8,
          connectNulls: false,
        };
        return line;
      }),
    };

    // A table per dataset: its series as columns, one row per category it has a value for.
    const groups =
      comparison === undefined
        ? [series]
        : [series.filter((s) => !s.compared), series.filter((s) => s.compared)];
    const tables = groups
      .filter((group) => group.length > 0)
      .map((group): ChartTable => {
        const theirs = group[0]?.compared === true;
        const names = distinct((theirs ? (comparison?.y ?? []) : values).map((y) => y.name));
        return {
          caption: tableCaption(
            `${names.join(", ")} by ${xColumn.name}`,
            comparison,
            theirs ? 1 : 0,
          ),
          columns: [
            { name: xColumn.name, numeric: false },
            ...group.map(({ name }) => ({ name, numeric: true })),
          ],
          rows: categories.flatMap((category, at) => {
            const cells = group.map(({ points, unit }) => {
              const value = points[at] ?? null;
              return value === null ? null : { value, unit };
            });
            return cells.every((cell) => cell === null) ? [] : [[category, ...cells]];
          }),
        };
      });

    return {
      option,
      tables,
      label: comparedLabel(`${kind} of ${yName} by ${xName}`, comparison, side),
      exploration: {
        zoomAxes: [
          {
            axis: "x" as const,
            kind: "category" as const,
            // Without aggregation each row is a category of its own, known by the row's ID.
            categories: slots.map(({ id, label: name }) => ({ id, label: name })),
          },
        ],
        describe: (seriesIndex: number, dataIndex: number) => {
          const point = series[seriesIndex];
          const value = point?.points[dataIndex] ?? null;
          if (point === undefined || value === null) return null;
          return {
            title: `${xColumn.name}: ${categories[dataIndex] ?? ""}`,
            values: [{ name: point.name, value, unit: point.unit }],
          };
        },
      },
    };
  };

  /**
   * Annotations on the chart's own series (D54): a point names its row, or with aggregation its
   * category, the x value. A stacked bar's marker sits on its own segment's end.
   */
  const barLinePlaces = (): AnnotationPlaces => {
    const keys = values.flatMap((y) => splits.map(({ split }) => seriesKey([y.id, split])));
    const slotOfRow = new Map<string, number>();
    slots.forEach(({ key }, index) => {
      for (const row of own.at.get(key) ?? []) slotOfRow.set(row.id, index);
    });
    const yUnits = distinct(values.map((y) => unitOf(y) ?? ""));
    const axes = {
      x: { kind: "category", name: xName, labels: categories },
      y: {
        kind: "number",
        name: settings.axes?.y?.label || distinct(values.map((y) => y.name)).join(", "),
        unit: yUnits.length === 1 && yUnits[0] !== "" ? yUnits[0] : undefined,
      },
    } as const;
    const top = (seriesIndex: number, at: number): number | null => {
      const value = ownSeries[seriesIndex]?.points[at] ?? null;
      if (value === null || !stacked) return value;
      // ECharts stacks values of the same sign.
      return ownSeries
        .slice(0, seriesIndex + 1)
        .map(({ points }) => points[at] ?? null)
        .filter((v): v is number => v !== null && v >= 0 === value >= 0)
        .reduce((total, v) => total + v, 0);
    };
    const at = (seriesIndex: number, index: number): MarkPlace | null => {
      const series = ownSeries[seriesIndex];
      const value = series?.points[index] ?? null;
      const y = top(seriesIndex, index);
      if (series === undefined || value === null || y === null) return null;
      return {
        kind: "point",
        x: index,
        y,
        text: `${series.name}, ${categories[index] ?? ""}: ${valueText({ value, unit: series.unit })}`,
      };
    };
    return makePlaces(
      axes,
      (seriesIndex, dataIndex) => {
        const seriesKeyOf = keys[seriesIndex];
        const slot = slots[dataIndex];
        const here = slot === undefined ? undefined : own.at.get(slot.key);
        const first = here?.[0];
        if (seriesKeyOf === undefined || first === undefined) return null;
        if ((ownSeries[seriesIndex]?.points[dataIndex] ?? null) === null) return null;
        if (each) return { kind: "point", rowId: first.id, seriesKey: seriesKeyOf };
        const value = anchorValue(first.data[xColumn.id]);
        return value === null
          ? null
          : { kind: "category", columnId: xColumn.id, value, seriesKey: seriesKeyOf };
      },
      (anchor) => {
        const seriesIndex = keys.indexOf(anchor.seriesKey);
        if (seriesIndex < 0) return null;
        if (anchor.kind === "point") {
          const index = slotOfRow.get(anchor.rowId);
          const row = rows.find(({ id }) => id === anchor.rowId);
          const split = splits[seriesIndex % splits.length]?.split ?? null;
          if (index === undefined || row === undefined) return null;
          if (split !== null && seriesOf(row) !== split) return null;
          return at(seriesIndex, index);
        }
        // Without aggregation a value can be in many places: the category is not drawn.
        if (each || anchor.columnId !== xColumn.id) return null;
        const index = slots.findIndex(({ key }) => key === label(anchor.value));
        return index < 0 ? null : at(seriesIndex, index);
      },
    );
  };

  const places = barLinePlaces();
  if (comparison?.layout !== "side-by-side") {
    return {
      kind: "chart",
      ...draw([...ownSeries, ...otherSeries], [...values, ...(comparison?.y ?? [])]),
      places,
    };
  }
  /** How far the bars or lines of one chart reach: stacked bars add up. */
  const reach = (series: readonly Series[]) =>
    stacked
      ? slots.flatMap((_, at) => {
          const here = series.map(({ points }) => points[at] ?? 0);
          return [
            combine(
              here.filter((value) => value > 0),
              "sum",
            ) ?? 0,
            combine(
              here.filter((value) => value < 0),
              "sum",
            ) ?? 0,
          ];
        })
      : series.flatMap(({ points }) => points.filter((value) => value !== null));
  const scale = sharedAxis([...reach(ownSeries), ...reach(otherSeries)], { zero: true, margin: 0 });
  return {
    kind: "chart",
    ...draw(ownSeries, values, 0, scale),
    places,
    beside: draw(otherSeries, comparison.y, 1, scale),
  };
}
