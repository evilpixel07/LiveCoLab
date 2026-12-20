import { BarChart, HeatmapChart, LineChart, ScatterChart } from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  VisualMapContinuousComponent,
} from "echarts/components";
import { init, use, type ECharts } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { ChartOption } from "../render/chart";
import { SERIES_COLORS, type ChartTheme } from "../render/common";
import {
  dragPansOption,
  isZoomed,
  pointText,
  withExploration,
  type Exploration,
  type ZoomAxisName,
  type ZoomRanges,
} from "../render/explore";

// Only the parts these charts use, drawn on a canvas. ECharts sets sizes through the style
// object, never a style attribute, so the strict CSP (no inline styles, no eval) holds.
use([
  BarChart,
  LineChart,
  ScatterChart,
  HeatmapChart,
  GridComponent,
  LegendComponent,
  VisualMapContinuousComponent,
  DataZoomComponent,
  TooltipComponent,
  CanvasRenderer,
]);

function token(style: CSSStyleDeclaration, name: string): string {
  return style.getPropertyValue(name).trim();
}

/**
 * A CSS color as `#rrggbb`, the form the heatmap scale mixes. The production build shortens
 * six-digit hex colors to three digits where it can, so tokens are normalized through a
 * canvas fill style.
 */
function hexColor(color: string): string {
  // A fresh context each time, so a token the canvas cannot read never keeps an earlier color.
  const context = document.createElement("canvas").getContext("2d");
  if (context === null) return color;
  context.fillStyle = color;
  return String(context.fillStyle);
}

/** The chart colors and font from the design tokens, so colors stay in the token file. */
export function readChartTheme(element: Element = document.documentElement): ChartTheme {
  const style = getComputedStyle(element);
  const color = (name: string) => hexColor(token(style, name));
  return {
    palette: SERIES_COLORS.map((name) => color(`--color-series-${name}`)),
    text: color("--color-text-muted"),
    gridline: color("--color-border"),
    surface: color("--color-surface"),
    font: token(style, "--font-sans"),
  };
}

/** The zoom components' IDs, as `withExploration` names them, for each axis. */
const ZOOM_IDS: readonly (readonly [string, ZoomAxisName])[] = [
  ["x-inside", "x"],
  ["x-slider", "x"],
  ["y-inside", "y"],
  ["y-slider", "y"],
];

/** The ranges after a `datazoom` event, which names the components it moved. */
function rangesAfter(ranges: ZoomRanges, event: unknown): ZoomRanges {
  const { batch } = event as { batch?: unknown[] };
  const next = { ...ranges };
  for (const change of batch ?? [event]) {
    const { dataZoomId, start, end } = change as Record<string, unknown>;
    const axis = ZOOM_IDS.find(([id]) => id === dataZoomId)?.[1];
    if (axis !== undefined && typeof start === "number" && typeof end === "number") {
      next[axis] = [start, end];
    }
  }
  return next;
}

const sameRanges = (a: ZoomRanges, b: ZoomRanges) =>
  (["x", "y"] as const).every((axis) => a[axis][0] === b[axis][0] && a[axis][1] === b[axis][1]);

/** Whether a point is in the part of the chart shown. */
function inView(chart: ECharts, option: ChartOption, seriesIndex: number, dataIndex: number) {
  const series = Array.isArray(option.series) ? option.series[seriesIndex] : undefined;
  const item: unknown = (series?.data as readonly unknown[] | undefined)?.[dataIndex];
  if (Array.isArray(item)) {
    const pixel = chart.convertToPixel({ gridIndex: 0 }, [Number(item[0]), Number(item[1])]);
    return Array.isArray(pixel) && chart.containPixel({ gridIndex: 0 }, pixel);
  }
  const x = chart.convertToPixel({ xAxisIndex: 0 }, dataIndex);
  return chart.containPixel({ gridIndex: 0 }, [Number(x), chart.getHeight() / 2]);
}

/**
 * Draws an ECharts option that can be explored: zoomed and panned to `ranges`, which are this
 * viewer's own and stay when the chart is redrawn after anyone's edit, and read point by point
 * with the mouse, a tap, or the arrow keys. The drawing is an image to assistive technology,
 * named by `label`; the data table next to it lists every value.
 */
export function ChartFigure({
  option,
  label,
  exploration,
  theme,
  ranges,
  onRanges,
}: {
  option: ChartOption;
  label: string;
  exploration: Exploration;
  theme: ChartTheme;
  ranges: ZoomRanges;
  onRanges: (ranges: ZoomRanges) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const hintId = useId();
  // What the chart shows now, which a gesture changes before `ranges` does.
  const shown = useRef(ranges);
  const wanted = useRef({ ranges, onRanges });
  useEffect(() => {
    wanted.current = { ranges, onRanges };
  });
  // The point the arrow keys are on, the series the legend hides, and the point as text.
  const point = useRef<{ series: number; index: number } | null>(null);
  const hidden = useRef<ReadonlySet<string>>(new Set());
  const [spoken, setSpoken] = useState("");
  const zoomed = isZoomed(ranges, exploration.zoomAxes);

  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    const instance = init(element, undefined, { renderer: "canvas" });
    chart.current = instance;
    instance.on("datazoom", (event) => {
      shown.current = rangesAfter(shown.current, event);
      if (!sameRanges(shown.current, wanted.current.ranges)) {
        wanted.current.onRanges(shown.current);
      }
    });
    instance.on("legendselectchanged", (event) => {
      const { selected } = event as { selected: Record<string, boolean> };
      hidden.current = new Set(Object.keys(selected).filter((name) => selected[name] === false));
    });
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(element);
    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const { ranges: current } = wanted.current;
    chart.current?.setOption(withExploration(option, exploration, current, theme), {
      notMerge: true,
    });
    shown.current = current;
    hidden.current = new Set();
  }, [option, exploration, theme]);

  useEffect(() => {
    chart.current?.setOption(dragPansOption(exploration, zoomed));
  }, [exploration, zoomed]);

  // The toolbar's zoom; a gesture has already moved the chart itself.
  useEffect(() => {
    if (sameRanges(ranges, shown.current)) return;
    chart.current?.dispatchAction({
      type: "dataZoom",
      batch: exploration.zoomAxes
        .filter(({ minSpan }) => minSpan < 100)
        .map(({ axis }) => ({
          dataZoomId: `${axis}-slider`,
          start: ranges[axis][0],
          end: ranges[axis][1],
        })),
    });
    shown.current = ranges;
  }, [ranges, exploration]);

  /** Shows the tooltip of the first readable point from `index` on, going by `step`. */
  function read(series: number, index: number, step: 1 | -1): boolean {
    const instance = chart.current;
    const all = Array.isArray(option.series) ? option.series : [];
    const target = all[series];
    if (instance === null || target === undefined || hidden.current.has(String(target.name))) {
      return false;
    }
    const count = (target.data as readonly unknown[] | undefined)?.length ?? 0;
    for (let at = index; at >= 0 && at < count; at += step) {
      const info = exploration.describe(series, at);
      if (info === null || !inView(instance, option, series, at)) continue;
      point.current = { series, index: at };
      instance.dispatchAction({ type: "showTip", seriesIndex: series, dataIndex: at });
      setSpoken(pointText(info));
      return true;
    }
    return false;
  }

  /** The first readable point of the first series from `series` on that has one, or null. */
  function readSeries(series: number, index: number, step: 1 | -1) {
    const count = Array.isArray(option.series) ? option.series.length : 0;
    for (let at = series; at >= 0 && at < count; at += step) {
      if (read(at, index, 1) || read(at, index, -1)) return;
    }
  }

  function leave() {
    point.current = null;
    chart.current?.dispatchAction({ type: "hideTip" });
    setSpoken("");
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const { series, index } = point.current ?? { series: 0, index: 0 };
    if (event.key === "Escape") leave();
    else if (point.current === null && event.key.startsWith("Arrow")) readSeries(0, 0, 1);
    else if (event.key === "ArrowRight") read(series, index + 1, 1);
    else if (event.key === "ArrowLeft") read(series, index - 1, -1);
    else if (event.key === "ArrowDown") readSeries(series + 1, index, 1);
    else if (event.key === "ArrowUp") readSeries(series - 1, index, -1);
    else return;
    event.preventDefault();
  }

  return (
    <div
      className="chart-plot"
      role="application"
      tabIndex={0}
      aria-label="Chart values"
      aria-describedby={hintId}
      onKeyDown={onKeyDown}
      // A click reads the point under it; only the keyboard starts at the first one.
      onFocus={(event) => {
        if (event.currentTarget.matches(":focus-visible")) readSeries(0, 0, 1);
      }}
      onBlur={leave}
    >
      <div
        ref={container}
        className={zoomed ? "chart-canvas chart-canvas-zoomed" : "chart-canvas"}
        role="img"
        aria-label={label}
      />
      <span id={hintId} className="visually-hidden">
        Use the left and right arrow keys to read the values, and up and down to change series.
      </span>
      <span className="visually-hidden" aria-live="polite">
        {spoken}
      </span>
    </div>
  );
}
