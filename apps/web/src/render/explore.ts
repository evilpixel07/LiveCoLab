import type {
  DataZoomComponentOption,
  GridComponentOption,
  TooltipComponentOption,
} from "echarts/components";
import type { ChartOption } from "./chart";
import type { ChartTheme } from "./common";

// Looking closer at a drawn chart (EXP-01, EXP-02): the zoomed part of each axis, and what a
// point's tooltip says. All of it belongs to one viewer; nothing here reaches the server.

/** The part of an axis shown, as percentages of its full length. */
export type ZoomRange = readonly [start: number, end: number];
export type ZoomRanges = Readonly<Record<ZoomAxisName, ZoomRange>>;
export type ZoomAxisName = "x" | "y";

export const FULL_RANGES: ZoomRanges = { x: [0, 100], y: [0, 100] };

/** An axis that can be zoomed, and the smallest part of it that can be shown. */
export interface ZoomAxis {
  axis: ZoomAxisName;
  /** A percentage; 100 when there is nothing to zoom into, such as a single category. */
  minSpan: number;
}

/** A category axis zooms in until two neighboring categories are left. */
export function categoryZoom(axis: ZoomAxisName, count: number): ZoomAxis {
  return { axis, minSpan: count <= 2 ? 100 : 100 / (count - 1) };
}

/** A number axis zooms in up to 100 times. */
export function valueZoom(axis: ZoomAxisName): ZoomAxis {
  return { axis, minSpan: 1 };
}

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

/** Rounding left over from arithmetic still counts as the end of the axis. */
const NEAR = 0.01;

export function isZoomed(ranges: ZoomRanges, axes: readonly ZoomAxis[]): boolean {
  return axes.some(({ axis }) => ranges[axis][0] > NEAR || ranges[axis][1] < 100 - NEAR);
}

export function canZoomIn(ranges: ZoomRanges, axes: readonly ZoomAxis[]): boolean {
  return axes.some(({ axis, minSpan }) => ranges[axis][1] - ranges[axis][0] > minSpan + NEAR);
}

/** Shows `factor` times as much of every axis, around the middle of what is shown now. */
export function zoomBy(ranges: ZoomRanges, axes: readonly ZoomAxis[], factor: number): ZoomRanges {
  const next: Record<ZoomAxisName, ZoomRange> = { ...ranges };
  for (const { axis, minSpan } of axes) {
    const [start, end] = ranges[axis];
    const span = Math.min(100, Math.max(minSpan, (end - start) * factor));
    const from = Math.min(100 - span, Math.max(0, (start + end - span) / 2));
    next[axis] = [from, from + span];
  }
  return next;
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 12 });

/** A value with its unit: "21.5 °C", "180°", "40%". */
export function valueText({ value, unit }: PointValue): string {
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

/** The zoom components for `ranges`: wheel, pinch, and drag on the plot, and a slider per axis. */
function zoomOption(
  option: ChartOption,
  { zoomAxes }: Exploration,
  ranges: ZoomRanges,
  theme: ChartTheme,
): DataZoomComponentOption[] {
  const accent = theme.palette[0] ?? theme.text;
  return zoomAxes
    .filter(({ minSpan }) => minSpan < 100)
    .flatMap(({ axis, minSpan }): DataZoomComponentOption[] => {
      const axisOption = axis === "x" ? option.xAxis : option.yAxis;
      const category = !Array.isArray(axisOption) && axisOption?.type === "category";
      const shared = {
        [axis === "x" ? "xAxisIndex" : "yAxisIndex"]: 0,
        start: ranges[axis][0],
        end: ranges[axis][1],
        minSpan,
        // Categories out of view are not drawn. Number axes keep their points, so that zooming
        // one axis never changes the other.
        filterMode: category ? ("filter" as const) : ("none" as const),
      };
      return [
        {
          type: "inside",
          id: `${axis}-inside`,
          ...shared,
          ...dragPans(isZoomed(ranges, zoomAxes)),
        },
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
      .filter(({ minSpan }) => minSpan < 100)
      .map(({ axis }) => ({ type: "inside", id: `${axis}-inside`, ...dragPans(zoomed) })),
  };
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
