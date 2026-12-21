import { BarChart, HeatmapChart, LineChart, ScatterChart } from "echarts/charts";
import {
  AriaComponent,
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
  rangesShowing,
  sameRanges,
  shownRanges,
  withExploration,
  zoomWindow,
  type Exploration,
  type ZoomRanges,
} from "../render/explore";

// Only the parts these charts use, drawn on a canvas. ECharts sets sizes through the style
// object, never a style attribute, so the strict CSP (no inline styles, no eval) holds.
use([
  AriaComponent,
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

/** A point's data item: `[x, y, …]` on scatter plots and heatmaps, else a value on the x axis. */
function itemOf(option: ChartOption, seriesIndex: number, dataIndex: number): unknown {
  const series = Array.isArray(option.series) ? option.series[seriesIndex] : undefined;
  return (series?.data as readonly unknown[] | undefined)?.[dataIndex];
}

/** Where a point is on each axis: category places or numbers. */
function positionOf(option: ChartOption, seriesIndex: number, dataIndex: number) {
  const item = itemOf(option, seriesIndex, dataIndex);
  return Array.isArray(item) ? { x: Number(item[0]), y: Number(item[1]) } : { x: dataIndex };
}

/**
 * ECharts' own accessibility: it makes the canvas an image described by `description`, the
 * chart's label with its filters, instead of a sentence it writes itself (EXP-06).
 */
function ariaOf(description: string) {
  return { enabled: true, label: { enabled: true, description } };
}

/** Said after a point the arrow keys brought into a zoomed chart's view. */
const VIEW_MOVED = "The zoomed view moved to show it.";

/** Whether a point is in the part of the chart shown. */
function inView(chart: ECharts, option: ChartOption, seriesIndex: number, dataIndex: number) {
  const item = itemOf(option, seriesIndex, dataIndex);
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
  wheelZoom,
  name = "Chart values",
}: {
  option: ChartOption;
  label: string;
  /** Tells two charts side by side apart. */
  name?: string;
  exploration: Exploration;
  theme: ChartTheme;
  ranges: ZoomRanges;
  onRanges: (ranges: ZoomRanges) => void;
  /** Whether the wheel zooms the chart instead of scrolling the page. */
  wheelZoom: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const hintId = useId();
  // What the chart shows now, which a gesture changes before `ranges` does.
  const shown = useRef(ranges);
  const wanted = useRef({ ranges, onRanges, exploration, wheelZoom, label });
  useEffect(() => {
    wanted.current = { ranges, onRanges, exploration, wheelZoom, label };
  });
  // The point the arrow keys are on, the series the legend hides, and the point as text.
  const point = useRef<{ series: number; index: number } | null>(null);
  const hidden = useRef<ReadonlySet<string>>(new Set());
  const [spoken, setSpoken] = useState("");
  const zoomed = isZoomed(ranges);

  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    const instance = init(element, undefined, { renderer: "canvas" });
    chart.current = instance;
    instance.on("datazoom", () => {
      const { ranges: known, onRanges: report, exploration: drawn } = wanted.current;
      shown.current = shownRanges(instance.getOption().dataZoom, drawn.zoomAxes);
      if (!sameRanges(shown.current, known)) report(shown.current);
    });
    instance.on("legendselectchanged", (event) => {
      const { selected } = event as { selected: Record<string, boolean> };
      hidden.current = new Set(Object.keys(selected).filter((name) => selected[name] === false));
    });
    // ECharts keeps the page from scrolling under a chart that can be zoomed, even with its own
    // wheel zoom off, so it gets the wheel only when the viewer chose to zoom with it.
    const onWheel = (event: WheelEvent) => {
      if (!wanted.current.wheelZoom) event.stopPropagation();
    };
    element.addEventListener("wheel", onWheel, { capture: true, passive: true });
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(element);
    return () => {
      observer.disconnect();
      element.removeEventListener("wheel", onWheel, { capture: true });
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const { ranges: current } = wanted.current;
    chart.current?.setOption(
      {
        ...withExploration(option, exploration, current, theme),
        aria: ariaOf(wanted.current.label),
      },
      { notMerge: true },
    );
    shown.current = current;
    hidden.current = new Set();
  }, [option, exploration, theme]);

  // The description can change without the drawing, for example when a filter is named.
  useEffect(() => {
    chart.current?.setOption({ aria: ariaOf(label) });
  }, [label]);

  useEffect(() => {
    chart.current?.setOption(dragPansOption(exploration, zoomed));
  }, [exploration, zoomed]);

  // The toolbar's zoom; a gesture has already moved the chart itself.
  useEffect(() => {
    if (sameRanges(ranges, shown.current)) return;
    chart.current?.dispatchAction({
      type: "dataZoom",
      batch: exploration.zoomAxes.map(({ axis }) => ({
        dataZoomId: `${axis}-slider`,
        ...zoomWindow(ranges[axis]),
      })),
    });
    shown.current = ranges;
  }, [ranges, exploration]);

  /**
   * Moves this viewer's zoom just far enough to show a point outside it, as a gesture would;
   * false when it cannot come into view.
   */
  function reveal(instance: ECharts, series: number, at: number): boolean {
    const next = rangesShowing(shown.current, exploration.zoomAxes, positionOf(option, series, at));
    if (sameRanges(next, shown.current)) return false;
    // Reported through the chart's own "datazoom" event, like a drag.
    instance.dispatchAction({
      type: "dataZoom",
      batch: exploration.zoomAxes.map(({ axis }) => ({
        dataZoomId: `${axis}-slider`,
        ...zoomWindow(next[axis]),
      })),
    });
    // The new view holds the point; the chart may draw it later.
    return true;
  }

  /**
   * Shows the tooltip of the first readable point from `index` on, going by `step`. With
   * `move`, a point outside the zoomed view is brought into it rather than skipped, and the
   * announcement says the view moved (D53).
   */
  function read(series: number, index: number, step: 1 | -1, move = true): boolean {
    const instance = chart.current;
    const all = Array.isArray(option.series) ? option.series : [];
    const target = all[series];
    if (instance === null || target === undefined || hidden.current.has(String(target.name))) {
      return false;
    }
    const count = (target.data as readonly unknown[] | undefined)?.length ?? 0;
    for (let at = index; at >= 0 && at < count; at += step) {
      const info = exploration.describe(series, at);
      if (info === null) continue;
      const moved = !inView(instance, option, series, at);
      if (moved && !(move && reveal(instance, series, at))) continue;
      point.current = { series, index: at };
      instance.dispatchAction({ type: "showTip", seriesIndex: series, dataIndex: at });
      setSpoken(moved ? `${pointText(info)}. ${VIEW_MOVED}` : pointText(info));
      return true;
    }
    return false;
  }

  /**
   * The point nearest `index` of the first series from `series` on that has one: one in view
   * if there is any, so a zoomed chart is read where it is, else one the view moves to.
   */
  function readSeries(series: number, index: number, step: 1 | -1) {
    const count = Array.isArray(option.series) ? option.series.length : 0;
    for (const move of [false, true]) {
      for (let at = series; at >= 0 && at < count; at += step) {
        if (read(at, index, 1, move) || read(at, index, -1, move)) return;
      }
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
      aria-label={name}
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
