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
  comparedLabel,
  distinct,
  label,
  numeric,
  schemeColors,
  seriesSplits,
  tableCaption,
  type ChartData,
  type ChartTable,
  type ChartTheme,
  type MissingMapping,
  type RenderResult,
} from "./common";
import { alignSlots, isOrdered, measureOf, sameMeasure, sharedAxis, slotsOf } from "./compare";
import { anchorValue, makePlaces, seriesKey, seriesParts, type MarkPlace } from "./annotations";
import { AXIS_MARGIN, numberAxis, valueText } from "./explore";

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
 * color and marker shape. A comparison dataset's points follow, against its own match field.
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
  const { comparison } = data;
  const xColumn = comparison?.join ?? column(encoding.x);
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
  const pointsOf = (from: typeof rows, x: DatasetColumn, y: DatasetColumn) =>
    from.flatMap((row) => {
      const px = numeric(row.data[x.id]);
      const py = numeric(row.data[y.id]);
      return px === null || py === null ? [] : [[px, py] as [number, number]];
    });
  const ofDataset = (name: string, index: 0 | 1) =>
    comparison === undefined ? name : `${name} · ${comparison.names[index]}`;
  const ownSeries = values.flatMap((y, yIndex) =>
    splits.map(({ split, place, places }) => ({
      place: yIndex * places + place,
      name: ofDataset(
        split === null ? y.name : values.length > 1 ? `${y.name} · ${split}` : split,
        0,
      ),
      column: y,
      points: pointsOf(
        split === null ? rows : rows.filter((row) => seriesOf(row) === split),
        xColumn,
        y,
      ),
    })),
  );
  const ownPlaces = values.length * (splits[0]?.places ?? 1);
  const otherSeries =
    comparison === undefined
      ? []
      : comparison.y.map((y, index) => ({
          place: ownPlaces + index,
          name: ofDataset(y.name, 1),
          column: y,
          points: pointsOf(comparison.rows, comparison.otherJoin, y),
        }));
  type Series = (typeof ownSeries)[number];
  const all = [...ownSeries, ...otherSeries];
  const valuesOn = (index: 0 | 1) =>
    all.flatMap(({ points }) => points.map((point) => point[index]));

  const axis = axisStyle(theme);
  const margin = `${AXIS_MARGIN * 100}%`;
  const scales =
    comparison?.layout === "side-by-side"
      ? ([0, 1] as const).map((index) =>
          sharedAxis(valuesOn(index), { zero: false, margin: AXIS_MARGIN }),
        )
      : null;
  const zoomAxes = ([0, 1] as const).map((index) =>
    numberAxis(index === 0 ? "x" : "y", valuesOn(index)),
  );
  const draw = (series: readonly Series[], fields: readonly DatasetColumn[], side: 0 | 1 = 0) => {
    const yName = settings.axes?.y?.label || distinct(fields.map((y) => y.name)).join(", ");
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
        ...scales?.[0],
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
        ...scales?.[1],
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
    // A table per dataset, one row per point; the series is named when there is more than one.
    const groups = [
      series.filter((s) => !otherSeries.includes(s)),
      series.filter((s) => otherSeries.includes(s)),
    ].filter((group) => group.length > 0);
    const tables = groups.map((group): ChartTable => {
      const theirs = otherSeries.includes(group[0] as Series);
      const named = group.length > 1;
      const yNames = distinct(group.map((s) => s.column.name)).join(", ");
      return {
        caption: tableCaption(`${yNames} by ${xColumn.name}`, comparison, theirs ? 1 : 0),
        columns: [
          ...(named ? [{ name: "Series", numeric: false }] : []),
          { name: xColumn.name, numeric: true },
          { name: yNames, numeric: true },
        ],
        rows: group.flatMap((s) =>
          s.points.map(([px, py]) => [
            ...(named ? [s.name] : []),
            { value: px, unit: xColumn.unit },
            { value: py, unit: s.column.unit },
          ]),
        ),
      };
    });
    return {
      option,
      tables,
      label: comparedLabel(`Scatter plot of ${yName} by ${xName}`, comparison, side),
      exploration: {
        zoomAxes,
        describe: (seriesIndex: number, dataIndex: number) => {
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
  };
  // Annotations name a point's row and series (D54); the rows of each series, as plotted.
  const keys = values.flatMap((y) => splits.map(({ split }) => seriesKey([y.id, split])));
  const plottedRows = ownSeries.map(({ column: y }, index) => {
    const split = splits[index % splits.length]?.split ?? null;
    return rows.filter(
      (row) =>
        (split === null || seriesOf(row) === split) &&
        numeric(row.data[xColumn.id]) !== null &&
        numeric(row.data[y.id]) !== null,
    );
  });
  const yUnits = distinct(values.map((y) => y.unit ?? ""));
  const places = makePlaces(
    {
      x: { kind: "number", name: xName, unit: xColumn.unit },
      y: {
        kind: "number",
        name: settings.axes?.y?.label || distinct(values.map((y) => y.name)).join(", "),
        unit: yUnits.length === 1 && yUnits[0] !== "" ? yUnits[0] : undefined,
      },
    },
    (seriesIndex, dataIndex) => {
      const row = plottedRows[seriesIndex]?.[dataIndex];
      const key = keys[seriesIndex];
      return row === undefined || key === undefined
        ? null
        : { kind: "point", rowId: row.id, seriesKey: key };
    },
    (anchor) => {
      const seriesIndex = keys.indexOf(anchor.seriesKey);
      const series = ownSeries[seriesIndex];
      if (anchor.kind !== "point" || series === undefined) return null;
      const index = plottedRows[seriesIndex]?.findIndex(({ id }) => id === anchor.rowId) ?? -1;
      const point = series.points[index];
      if (point === undefined) return null;
      const [x, y] = point;
      return {
        kind: "point",
        x,
        y,
        text: `${series.name}, ${xColumn.name} ${valueText({ value: x, unit: xColumn.unit })}: ${valueText({ value: y, unit: series.column.unit })}`,
      };
    },
  );
  return comparison?.layout === "side-by-side"
    ? {
        kind: "chart",
        ...draw(ownSeries, values),
        places,
        beside: draw(otherSeries, comparison.y, 1),
      }
    : { kind: "chart", ...draw(all, [...values, ...(comparison?.y ?? [])]), places };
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
 * surface color to the scheme's color, centered on the midpoint. Both ends are labeled. A
 * comparison dataset gets a heatmap of its own with the same categories; the two share one color
 * scale when they show the same measure in the same units, and otherwise each has its own,
 * labeled with its measure (D52).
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
  const { comparison } = data;
  const xColumn = comparison?.join ?? column(encoding.x);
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
  const otherY = comparison?.category;
  const otherValue = comparison?.y[0];
  const slotsWith = (own: DatasetColumn, other: DatasetColumn | undefined) => {
    const { slots } = slotsOf(rows, own.id, false);
    if (comparison === undefined || other === undefined) return slots;
    return alignSlots(
      slots,
      slotsOf(comparison.rows, other.id, false).slots,
      isOrdered(own, other),
    );
  };
  const xCategories = slotsWith(xColumn, comparison?.otherJoin).map((slot) => slot.label);
  const yCategories = slotsWith(yColumn, otherY).map((slot) => slot.label);
  const aggregate = encoding.aggregate ?? "none";
  const cellsOf = (from: typeof rows, xId: string, yId: string, valueId: string) => {
    const numbersAt = new Map<string, number[]>();
    for (const { data: cells } of from) {
      const value = numeric(cells[valueId]);
      const key = JSON.stringify([label(cells[xId]), label(cells[yId])]);
      const there = numbersAt.get(key) ?? [];
      if (value !== null) there.push(value);
      numbersAt.set(key, there);
    }
    return yCategories.flatMap((y, yIndex) =>
      xCategories.flatMap((x, xIndex) => {
        const there = numbersAt.get(JSON.stringify([x, y]));
        // The other dataset may have a category this one lacks: no cell, rather than a count of 0.
        if (there === undefined && comparison !== undefined) return [];
        const numbers = there ?? [];
        const value = aggregate === "none" ? (numbers[0] ?? null) : combine(numbers, aggregate);
        return value === null ? [] : [[xIndex, yIndex, value] as [number, number, number]];
      }),
    );
  };
  const ownCells = cellsOf(rows, xColumn.id, yColumn.id, valueColumn.id);
  const otherCells =
    comparison === undefined || otherY === undefined || otherValue === undefined
      ? []
      : cellsOf(comparison.rows, comparison.otherJoin.id, otherY.id, otherValue.id);

  const colors = schemeColors(theme, settings.colorScheme);
  const high = colors[0] ?? theme.text;
  const diverging = settings.heatmap?.scale === "diverging";
  const inRange = diverging
    ? [colors[2] ?? high, theme.surface, high]
    : [mix(high, theme.surface, 0.85), high];
  /** The ends of a color scale around these cells' values. */
  const rangeOf = (...from: (readonly [number, number, number][])[]) => {
    const found = from.flat().map(([, , value]) => value);
    const min = found.length === 0 ? 0 : Math.min(...found);
    let max = found.length === 0 ? 1 : Math.max(...found);
    if (diverging) {
      const midpoint = settings.heatmap?.midpoint ?? 0;
      const reach = Math.max(Math.abs(max - midpoint), Math.abs(min - midpoint)) || 1;
      return { min: midpoint - reach, max: midpoint + reach };
    }
    if (min === max) max = min + 1;
    return { min, max };
  };
  // Compared heatmaps share one scale only when the same color means the same value (D52).
  const colorScales =
    otherY === undefined || otherValue === undefined
      ? undefined
      : {
          shared: sameMeasure(valueColumn, otherValue, aggregate),
          measures: [measureOf(valueColumn, aggregate), measureOf(otherValue, aggregate)] as const,
        };
  const ownRange =
    colorScales?.shared === false ? rangeOf(ownCells) : rangeOf(ownCells, otherCells);
  const otherRange = colorScales?.shared === false ? rangeOf(otherCells) : ownRange;

  const axis = axisStyle(theme);
  const xName = settings.axes?.x?.label || xColumn.name;
  const scale = diverging ? "diverging" : "sequential";
  const draw = (
    cells: readonly [number, number, number][],
    yField: DatasetColumn,
    valueField: DatasetColumn,
    side: 0 | 1 = 0,
  ) => {
    const { min, max } = side === 0 ? ownRange : otherRange;
    // Each compared scale names what it measures, beside its low end; one shared scale, one name.
    const measure = colorScales?.measures[colorScales.shared ? 0 : side];
    const scaleText = `${scale} scale from ${rangeLabel(min)} to ${rangeLabel(max)}`;
    const scaleNote =
      colorScales === undefined
        ? ""
        : colorScales.shared
          ? ", one color scale for both"
          : `, its own color scale for ${measure ?? valueField.name}`;
    const yName = settings.axes?.y?.label || yField.name;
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
        text: [
          rangeLabel(max),
          measure === undefined ? rangeLabel(min) : `${measure}: ${rangeLabel(min)}`,
        ],
        textStyle: axis.axisLabel,
        inRange: { color: inRange },
      },
      series: [
        {
          type: "heatmap",
          name: valueField.name,
          data: [...cells],
          itemStyle: { borderColor: theme.surface, borderWidth: 2 },
        },
      ],
    };
    // One row per cell drawn, in the order of the y and then the x categories.
    const tableMeasure = aggregate === "count" ? "count" : valueField.name;
    const unit = aggregate === "count" ? undefined : valueField.unit;
    const table: ChartTable = {
      caption: tableCaption(
        `${tableMeasure} by ${xColumn.name} and ${yField.name}`,
        comparison,
        side,
      ),
      columns: [
        { name: xColumn.name, numeric: false },
        { name: yField.name, numeric: false },
        { name: tableMeasure, numeric: true },
      ],
      rows: cells.map(([x, y, value]) => [
        xCategories[x] ?? "",
        yCategories[y] ?? "",
        { value, unit },
      ]),
    };
    return {
      option,
      tables: [table],
      label: comparedLabel(
        `Heatmap of ${valueField.name} by ${xName} and ${yName}, ${scaleText}${scaleNote}`,
        comparison,
        side,
      ),
      exploration: {
        zoomAxes: (
          [
            ["x", xCategories],
            ["y", yCategories],
          ] as const
        ).map(([name, names]) => ({
          axis: name,
          kind: "category" as const,
          categories: names.map((category) => ({ id: category, label: category })),
        })),
        describe: (_seriesIndex: number, dataIndex: number) => {
          const cell = cells[dataIndex];
          if (cell === undefined) return null;
          const [x, y, value] = cell;
          return {
            title: `${xCategories[x] ?? ""} · ${yCategories[y] ?? ""}`,
            values: [
              {
                name: valueField.name,
                value,
                unit: aggregate === "count" ? undefined : valueField.unit,
              },
            ],
          };
        },
      },
    };
  };
  // A cell is a row's when each cell is one row (the first one, as drawn), else the x value
  // with the row of cells in its series key (D54).
  const valueKey = seriesKey([valueColumn.id]);
  const rowOfCell = (x: string, y: string) =>
    rows.find(
      ({ data: cells }) =>
        label(cells[xColumn.id]) === x &&
        label(cells[yColumn.id]) === y &&
        numeric(cells[valueColumn.id]) !== null,
    );
  const cellPlace = (x: number, y: number): MarkPlace | null => {
    const cell = ownCells.find(([cx, cy]) => cx === x && cy === y);
    if (cell === undefined) return null;
    const unit = aggregate === "count" ? undefined : valueColumn.unit;
    return {
      kind: "point",
      x,
      y,
      text: `${valueColumn.name}, ${xCategories[x] ?? ""} · ${yCategories[y] ?? ""}: ${valueText({ value: cell[2], unit })}`,
    };
  };
  const places = makePlaces(
    {
      x: { kind: "category", name: xName, labels: xCategories },
      y: { kind: "category", name: settings.axes?.y?.label || yColumn.name, labels: yCategories },
    },
    (_seriesIndex, dataIndex) => {
      const cell = ownCells[dataIndex];
      const x = xCategories[cell?.[0] ?? -1];
      const y = yCategories[cell?.[1] ?? -1];
      const row = x === undefined || y === undefined ? undefined : rowOfCell(x, y);
      if (row === undefined || y === undefined) return null;
      if (aggregate === "none") return { kind: "point", rowId: row.id, seriesKey: valueKey };
      const value = anchorValue(row.data[xColumn.id]);
      return value === null
        ? null
        : {
            kind: "category",
            columnId: xColumn.id,
            value,
            seriesKey: seriesKey([valueColumn.id, yColumn.id, y]),
          };
    },
    (anchor) => {
      if (anchor.kind === "point") {
        const row = rows.find(({ id }) => id === anchor.rowId);
        if (anchor.seriesKey !== valueKey || row === undefined) return null;
        const x = xCategories.indexOf(label(row.data[xColumn.id]));
        const y = yCategories.indexOf(label(row.data[yColumn.id]));
        return cellPlace(x, y);
      }
      const [value, yId, y] = seriesParts(anchor.seriesKey) ?? [];
      if (value !== valueColumn.id || yId !== yColumn.id || anchor.columnId !== xColumn.id) {
        return null;
      }
      return cellPlace(xCategories.indexOf(label(anchor.value)), yCategories.indexOf(y ?? ""));
    },
  );
  return {
    kind: "chart",
    ...draw(ownCells, yColumn, valueColumn),
    places,
    ...(otherY === undefined || otherValue === undefined
      ? {}
      : { beside: draw(otherCells, otherY, otherValue, 1), ...(colorScales && { colorScales }) }),
  };
}
