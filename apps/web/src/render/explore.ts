import type {
  DataZoomComponentOption,
  GridComponentOption,
  TooltipComponentOption,
} from "echarts/components";
import type { ChartOption } from "./chart";
import type { ChartTheme } from "./common";

// Looking closer at a drawn chart (EXP-01, EXP-02): the zoomed part of each axis, and what a
// point's tooltip says. All of it belongs to one viewer; nothing here reaches the server.

/** A category as data: its ID stays when its label or its place on the axis changes. */
export interface CategoryKey {
  id: string;
  label: string;
}

export type ZoomAxisName = "x" | "y";

/** An axis that can be zoomed: its categories in order, or its lowest and highest number. */
export type ZoomAxis =
  | { axis: ZoomAxisName; kind: "category"; categories: readonly CategoryKey[] }
  | { axis: ZoomAxisName; kind: "number"; data: readonly [low: number, high: number] | null };

export function numberAxis(axis: ZoomAxisName, values: readonly number[]): ZoomAxis {
  let data: [number, number] | null = null;
  for (const value of values) {
    data = data === null ? [value, value] : [Math.min(data[0], value), Math.max(data[1], value)];
  }
  return { axis, kind: "number", data };
}

/** The part of an axis shown: category positions, both included, or numbers; null is all of it. */
export type ZoomRange = readonly [from: number, to: number] | null;
export type ZoomRanges = Readonly<Record<ZoomAxisName, ZoomRange>>;

export const FULL_RANGES: ZoomRanges = { x: null, y: null };

/** One value of a point, with the series or field it belongs to. */
export interface PointValue {
  name: string;
  value: number;
  unit?: string | undefined;
}

/** What a point, bar, or cell stands for. */
export interface PointInfo {
  title: string;
  values: PointValue[];
}

/** How a drawn chart can be explored. */
export interface Exploration {
  zoomAxes: ZoomAxis[];
  /** What the point at these ECharts indexes stands for; null for an empty one. */
  describe: (seriesIndex: number, dataIndex: number) => PointInfo | null;
}

/** The margin a number axis keeps at both ends, as a part of its data (`boundaryGap`). */
export const AXIS_MARGIN = 0.05;

/** The whole axis and the smallest part of it to show; null when there is nothing to zoom into. */
function limits(axis: ZoomAxis): { low: number; high: number; minSpan: number } | null {
  if (axis.kind === "category") {
    // Two neighboring categories are the closest view.
    const last = axis.categories.length - 1;
    return last < 2 ? null : { low: 0, high: last, minSpan: 1 };
  }
  if (axis.data === null || axis.data[0] === axis.data[1]) return null;
  const margin = (axis.data[1] - axis.data[0]) * AXIS_MARGIN;
  const [low, high] = [axis.data[0] - margin, axis.data[1] + margin];
  // Up to 100 times closer.
  return { low, high, minSpan: (high - low) / 100 };
}

/** Rounding left over from arithmetic still counts as the end of the axis. */
const NEAR = 1e-4;

/** `range` moved inside the axis and widened to the smallest view; null when it is all of it. */
function fit(axis: ZoomAxis, [from, to]: readonly [number, number]): ZoomRange {
  const whole = limits(axis);
  if (whole === null) return null;
  const { low, high, minSpan } = whole;
  const span = Math.min(high - low, Math.max(minSpan, to - from));
  const start = Math.min(high - span, Math.max(low, from));
  const near = (high - low) * NEAR;
  if (start <= low + near && start + span >= high - near) return null;
  return [start, start + span];
}

export function isZoomed(ranges: ZoomRanges): boolean {
  return ranges.x !== null || ranges.y !== null;
}

export function canZoomIn(ranges: ZoomRanges, axes: readonly ZoomAxis[]): boolean {
  return axes.some((axis) => {
    const whole = limits(axis);
    if (whole === null) return false;
    const [from, to] = ranges[axis.axis] ?? [whole.low, whole.high];
    return to - from > whole.minSpan * (1 + NEAR);
  });
}

/** Shows `factor` times as much of every axis, around the middle of what is shown now. */
export function zoomBy(ranges: ZoomRanges, axes: readonly ZoomAxis[], factor: number): ZoomRanges {
  const next: Record<ZoomAxisName, ZoomRange> = { ...ranges };
  for (const axis of axes) {
    const whole = limits(axis);
    if (whole === null) continue;
    const [from, to] = ranges[axis.axis] ?? [whole.low, whole.high];
    const half = Math.max(whole.minSpan, (to - from) * factor) / 2;
    let [start, end] = [(from + to) / 2 - half, (from + to) / 2 + half];
    if (axis.kind === "category") {
      // Outward when zooming out, so as many steps out as in show the whole axis again.
      [start, end] =
        factor > 1 ? [Math.floor(start), Math.ceil(end)] : [Math.round(start), Math.round(end)];
    }
    next[axis.axis] = fit(axis, [start, end]);
  }
  return next;
}

/**
 * The view moved just far enough, at the size it has, that a point at these positions (category
 * places, or numbers) is in it, with some room on a number axis; how the arrow keys reach points
 * outside a zoomed chart (D53). An axis shown whole stays so.
 */
export function rangesShowing(
  ranges: ZoomRanges,
  axes: readonly ZoomAxis[],
  at: Partial<Record<ZoomAxisName, number>>,
): ZoomRanges {
  const next: Record<ZoomAxisName, ZoomRange> = { ...ranges };
  for (const axis of axes) {
    const range = ranges[axis.axis];
    const position = at[axis.axis];
    if (range === null || position === undefined || !Number.isFinite(position)) continue;
    const [from, to] = range;
    const room = axis.kind === "number" ? (to - from) * AXIS_MARGIN : 0;
    let shift = 0;
    if (position < from) shift = position - room - from;
    else if (position > to) shift = position + room - to;
    if (shift !== 0) next[axis.axis] = fit(axis, [from + shift, to + shift]);
  }
  return next;
}

const rangeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

/**
 * What a zoomed view shows, in words, for those who cannot see the axes: "Showing 2026-10-13 to
 * 2026-10-20." Null when it shows everything.
 */
export function shownText(ranges: ZoomRanges, axes: readonly ZoomAxis[]): string | null {
  const parts = axes.flatMap((axis) => {
    const range = ranges[axis.axis];
    if (range === null) return [];
    let ends: [string, string];
    if (axis.kind === "category") {
      const last = axis.categories.length - 1;
      const place = (at: number) => Math.min(last, Math.max(0, Math.round(at)));
      ends = [
        axis.categories[place(range[0])]?.label ?? "",
        axis.categories[place(range[1])]?.label ?? "",
      ];
    } else {
      ends = [rangeFormat.format(range[0]), rangeFormat.format(range[1])];
    }
    return [`${ends[0]} to ${ends[1]}${axis.axis === "y" ? " on the y axis" : ""}`];
  });
  return parts.length === 0 ? null : `Showing ${parts.join(", and ")}.`;
}

/** Whether two views show the same, apart from rounding. */
export function sameRanges(a: ZoomRanges, b: ZoomRanges): boolean {
  return (["x", "y"] as const).every((axis) => {
    const [one, other] = [a[axis], b[axis]];
    if (one === null || other === null) return one === other;
    const near = (one[1] - one[0]) * NEAR;
    return Math.abs(one[0] - other[0]) <= near && Math.abs(one[1] - other[1]) <= near;
  });
}

/**
 * What a zoomed chart shows, as data instead of positions, so the same categories, dates, or
 * numbers stay in view when a live update adds, moves, or removes others.
 */
export type ZoomView = Partial<
  Record<
    ZoomAxisName,
    { categories: readonly CategoryKey[] } | { numbers: readonly [from: number, to: number] }
  >
>;

/** The data in view, to find again after an update; null when everything is shown. */
export function viewOf(ranges: ZoomRanges, axes: readonly ZoomAxis[]): ZoomView | null {
  const view: ZoomView = {};
  for (const axis of axes) {
    const range = ranges[axis.axis];
    if (range === null) continue;
    view[axis.axis] =
      axis.kind === "category"
        ? { categories: axis.categories.slice(range[0], range[1] + 1) }
        : { numbers: range };
  }
  return Object.keys(view).length === 0 ? null : view;
}

/** Where the categories of a view are now: by ID, or by label when every ID was replaced. */
function findCategories(
  wanted: readonly CategoryKey[],
  categories: readonly CategoryKey[],
): [number, number] | null {
  for (const key of ["id", "label"] as const) {
    const keys = new Set(wanted.map((category) => category[key]));
    const from = categories.findIndex((category) => keys.has(category[key]));
    if (from !== -1) return [from, categories.findLastIndex((c) => keys.has(c[key]))];
  }
  return null;
}

/**
 * The ranges that keep `view` on screen with the axes as they are now. A view that lost some of
 * its data is cut to what is left; null when nothing is left on an axis.
 */
export function rangesOf(view: ZoomView, axes: readonly ZoomAxis[]): ZoomRanges | null {
  const ranges: Record<ZoomAxisName, ZoomRange> = { ...FULL_RANGES };
  for (const axis of axes) {
    const wanted = view[axis.axis];
    if (wanted === undefined) continue;
    let found: readonly [number, number] | null = null;
    if ("categories" in wanted && axis.kind === "category") {
      found = findCategories(wanted.categories, axis.categories);
    } else if ("numbers" in wanted && axis.kind === "number" && axis.data !== null) {
      const [from, to] = wanted.numbers;
      const whole = limits(axis);
      if (from <= axis.data[1] && to >= axis.data[0]) {
        found = whole === null ? axis.data : [Math.max(from, whole.low), Math.min(to, whole.high)];
      }
    }
    if (found === null) return null;
    ranges[axis.axis] = fit(axis, found);
  }
  return ranges;
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 12 });

/** A value with its unit: "21.5 °C", "180°", "40%". */
export function valueText({ value, unit }: Omit<PointValue, "name"> & { name?: string }): string {
  const text = numberFormat.format(value);
  if (unit === undefined || unit === "") return text;
  return unit === "°" || unit === "%" ? `${text}${unit}` : `${text} ${unit}`;
}

/** The tooltip in one sentence, for screen readers. */
export function pointText({ title, values }: PointInfo): string {
  return `${title}. ${values.map((value) => `${value.name}: ${valueText(value)}`).join(", ")}`;
}

/** Most values in one tooltip; a line chart lists every series at a category. */
const MAX_TOOLTIP_VALUES = 10;

/** The parts of an ECharts tooltip parameter that are used. */
interface TooltipParam {
  seriesIndex?: number;
  dataIndex?: number;
  color?: unknown;
}

/**
 * The tooltip for one point, or for every line at a category. Built from elements, never from
 * an HTML string: names come from people's data, and the CSP allows no inline style attributes.
 */
function tooltipElement(
  params: TooltipParam | readonly TooltipParam[],
  describe: Exploration["describe"],
): HTMLElement | string {
  const list = Array.isArray(params)
    ? (params as readonly TooltipParam[])
    : [params as TooltipParam];
  const points = list.flatMap(({ seriesIndex = 0, dataIndex = -1, color }) => {
    const info = describe(seriesIndex, dataIndex);
    return info === null ? [] : [{ info, color }];
  });
  const first = points[0];
  if (first === undefined) return "";
  const add = (parent: HTMLElement, className: string, text = "") => {
    const child = document.createElement("div");
    child.className = className;
    child.textContent = text;
    parent.append(child);
    return child;
  };
  const root = document.createElement("div");
  root.className = "chart-tooltip";
  add(root, "chart-tooltip-title", first.info.title);
  const values = points.flatMap(({ info, color }) =>
    info.values.map((value) => ({ value, color })),
  );
  for (const { value, color } of values.slice(0, MAX_TOOLTIP_VALUES)) {
    const row = add(root, "chart-tooltip-row");
    const marker = add(row, "chart-tooltip-marker");
    if (typeof color === "string") marker.style.backgroundColor = color;
    add(row, "chart-tooltip-name", value.name);
    add(row, "chart-tooltip-value tabular-nums", valueText(value));
  }
  const more = values.length - MAX_TOOLTIP_VALUES;
  if (more > 0) add(root, "meta", `and ${more} more`);
  return root;
}

/** Room for the slider below the x axis, or right of the y axis. */
const SLIDER_ROOM = 36;

/** A range for ECharts, which takes positions and numbers as values and the whole as percents. */
export function zoomWindow(range: ZoomRange) {
  return range === null ? { start: 0, end: 100 } : { startValue: range[0], endValue: range[1] };
}

/** The zoom components for `ranges`: wheel, pinch, and drag on the plot, and a slider per axis. */
function zoomOption(
  option: ChartOption,
  { zoomAxes }: Exploration,
  ranges: ZoomRanges,
  theme: ChartTheme,
): DataZoomComponentOption[] {
  const accent = theme.palette[0] ?? theme.text;
  return zoomAxes.flatMap((zoomAxis): DataZoomComponentOption[] => {
    const whole = limits(zoomAxis);
    if (whole === null) return [];
    const { axis, kind } = zoomAxis;
    const shared = {
      [axis === "x" ? "xAxisIndex" : "yAxisIndex"]: 0,
      ...zoomWindow(ranges[axis]),
      minSpan: (whole.minSpan / (whole.high - whole.low)) * 100,
      // Categories out of view are not drawn; a comment's range stays while any of it is in view.
      // Number axes keep their points, so that zooming one axis never changes the other.
      filterMode: kind === "category" ? ("weakFilter" as const) : ("none" as const),
    };
    return [
      { type: "inside", id: `${axis}-inside`, ...shared, ...dragPans(isZoomed(ranges)) },
      {
        type: "slider",
        id: `${axis}-slider`,
        ...shared,
        ...(axis === "x"
          ? { height: 20, bottom: "visualMap" in option ? 48 : 8 }
          : { width: 20, right: 8 }),
        brushSelect: false,
        showDataShadow: false,
        showDetail: false,
        borderColor: theme.gridline,
        fillerColor: `${accent}26`,
        handleStyle: { color: theme.surface, borderColor: accent },
        moveHandleStyle: { color: theme.text },
        emphasis: { handleStyle: { borderColor: accent }, moveHandleStyle: { color: accent } },
      },
    ];
  });
}

/** Dragging pans only a zoomed chart; otherwise a swipe on a phone scrolls the page. */
function dragPans(zoomed: boolean) {
  return { moveOnMouseMove: zoomed, preventDefaultMouseMove: zoomed };
}

/** The change to a drawn chart's option when it becomes zoomed, or whole again. */
export function dragPansOption({ zoomAxes }: Exploration, zoomed: boolean) {
  return {
    dataZoom: zoomAxes
      .filter((axis) => limits(axis) !== null)
      .map(({ axis }) => ({ type: "inside", id: `${axis}-inside`, ...dragPans(zoomed) })),
  };
}

/** The ranges a drawn chart shows, from the zoom components in its current option. */
export function shownRanges(dataZoom: unknown, axes: readonly ZoomAxis[]): ZoomRanges {
  const components = (Array.isArray(dataZoom) ? dataZoom : []) as Record<string, unknown>[];
  const ranges: Record<ZoomAxisName, ZoomRange> = { ...FULL_RANGES };
  for (const axis of axes) {
    const shown = components.find(({ id }) => id === `${axis.axis}-slider`);
    if (shown === undefined) continue;
    const { start, end, startValue, endValue } = shown;
    if (Number(start) <= NEAR * 100 && Number(end) >= 100 - NEAR * 100) continue;
    ranges[axis.axis] = fit(axis, [Number(startValue), Number(endValue)]);
  }
  return ranges;
}

/** The parts `withExploration` sets; the rest of the chart's option passes through. */
export type ExploredOption = {
  grid: GridComponentOption & { bottom: number; right: number };
  dataZoom: DataZoomComponentOption[];
  tooltip: TooltipComponentOption;
};

/** The chart's option with zooming, panning, and tooltips. */
export function withExploration(
  option: ChartOption,
  exploration: Exploration,
  ranges: ZoomRanges,
  theme: ChartTheme,
): ExploredOption {
  const dataZoom = zoomOption(option, exploration, ranges, theme);
  const grid = Array.isArray(option.grid) ? {} : (option.grid ?? {});
  const room = (id: string, side: unknown) =>
    (typeof side === "number" ? side : 0) + (dataZoom.some((d) => d.id === id) ? SLIDER_ROOM : 0);
  const series = Array.isArray(option.series) ? option.series[0] : option.series;
  const tooltip: TooltipComponentOption = {
    // Lines are read at a category, so points too close to mark are still found.
    trigger: series?.type === "line" ? "axis" : "item",
    confine: true,
    transitionDuration: 0,
    backgroundColor: theme.surface,
    borderColor: theme.gridline,
    textStyle: { fontFamily: theme.font, color: theme.text },
    formatter: (params) => tooltipElement(params, exploration.describe),
  };
  return {
    ...option,
    grid: {
      ...grid,
      bottom: room("x-slider", grid.bottom),
      right: room("y-slider", grid.right),
    },
    dataZoom,
    tooltip,
  };
}
