import { BarChart, CustomChart, HeatmapChart, LineChart, ScatterChart } from "echarts/charts";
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
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { CollaboratorCursors } from "./CollaboratorCursors";
import { axisKinds, chartPointAt, pixelAt } from "./cursorPosition";
import type { ChartPoint, PresenceStore } from "./presenceStore";
import {
  MARK_SERIES_IDS,
  marksSeries,
  placeRegion,
  regionFrom,
  withMarks,
  type AnnotationPlaces,
  type AxisName,
  type DraftRegion,
  type Mark,
  type MarkStyle,
  type PointAnchor,
  type RegionAnchor,
} from "../render/annotations";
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
  CustomChart,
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

/** The markers' colors and font from the design tokens. */
export function readMarkStyle(element: Element = document.documentElement): MarkStyle {
  const style = getComputedStyle(element);
  const color = (name: string) => hexColor(token(style, name));
  return {
    accent: color("--color-primary"),
    muted: color("--color-text-muted"),
    onAccent: color("--color-on-primary"),
    surface: color("--color-surface"),
    font: token(style, "--font-sans"),
  };
}

/** Annotations on a drawing (EXP-05): its markers, and what a click, Enter, or drag starts. */
export interface FigureComments {
  places: AnnotationPlaces;
  marks: readonly Mark[];
  style: MarkStyle;
  /** Comment mode: a click or Enter on a point, or a drag, starts a comment. */
  commenting: boolean;
  /** A point to comment on; null when the point cannot take one. */
  onPoint: (anchor: PointAnchor | null) => void;
  onRegion: (anchor: RegionAnchor) => void;
  /** A marker was selected. */
  onSelect: (annotationId: string) => void;
}

/** How far the pointer moves before a press becomes a drag, in pixels. */
const DRAG_THRESHOLD = 6;
/** How near a line's point a click in comment mode must be, above or below it, in pixels. */
const NEAR_LINE_PX = 24;

/** The drawing with its markers, when it has comments. */
function withAnnotations(option: ChartOption, { comments }: { comments?: FigureComments }) {
  if (comments === undefined) return option;
  return withMarks(option, marksSeries(comments.marks, comments.places.axes, comments.style));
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
  comments,
  presence,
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
  /** The chart's own drawing shows annotations; a compared dataset's beside it does not. */
  comments?: FigureComments | undefined;
  /** Collaborators' cursors, on the chart's own drawing only, and this viewer's sent to them. */
  presence?: PresenceStore | null | undefined;
}) {
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const hintId = useId();
  // What the chart shows now, which a gesture changes before `ranges` does.
  const shown = useRef(ranges);
  const wanted = useRef({
    ranges,
    onRanges,
    exploration,
    wheelZoom,
    label,
    comments,
    option,
    presence,
  });
  useEffect(() => {
    wanted.current = {
      ranges,
      onRanges,
      exploration,
      wheelZoom,
      label,
      comments,
      option,
      presence,
    };
  });
  // Whatever draws over the chart in page coordinates listens for the chart moving.
  const viewListeners = useRef(new Set<() => void>());
  const subscribeView = useCallback((listener: () => void) => {
    viewListeners.current.add(listener);
    return () => {
      viewListeners.current.delete(listener);
    };
  }, []);
  const commenting = comments?.commenting === true;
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
    // Comments: a marker selects its thread; in comment mode a point starts a comment, and a
    // drag across the plot a range, drawn dashed while it is dragged.
    let hit = false;
    let dragged = false;
    let press: { x: number; y: number } | null = null;
    let dragging = false;
    instance.on("click", (params) => {
      const notes = wanted.current.comments;
      const event = params as {
        seriesId?: string;
        name?: string;
        componentType?: string;
        seriesIndex?: number;
        dataIndex?: number;
      };
      if (notes === undefined || dragged) return;
      if (event.seriesId !== undefined && MARK_SERIES_IDS.has(event.seriesId)) {
        hit = true;
        if (event.name !== undefined && event.name !== "") notes.onSelect(event.name);
        return;
      }
      if (notes.commenting && event.componentType === "series") {
        hit = true;
        const { seriesIndex = -1, dataIndex = -1 } = event;
        notes.onPoint(notes.places.anchorAt(seriesIndex, dataIndex));
      }
    });
    const drawDraft = (draft: DraftRegion | null) => {
      const notes = wanted.current.comments;
      if (notes === undefined) return;
      instance.setOption({
        series: marksSeries(notes.marks, notes.places.axes, notes.style, draft),
      });
    };
    const regionAt = (from: { x: number; y: number }, to: { x: number; y: number }) => {
      const notes = wanted.current.comments;
      if (notes === undefined) return null;
      const axis: AxisName = Math.abs(to.x - from.x) >= Math.abs(to.y - from.y) ? "x" : "y";
      const finder = axis === "x" ? { xAxisIndex: 0 } : { yAxisIndex: 0 };
      const at = (pixel: { x: number; y: number }) =>
        Number(instance.convertFromPixel(finder, axis === "x" ? pixel.x : pixel.y));
      return regionFrom(notes.places.axes, axis, at(from), at(to));
    };
    const zr = instance.getZr();
    // This viewer's pointer, in the chart's coordinates, for the others' screens (COL-01).
    zr.on("mousemove", (event) => {
      const { presence: sharing, option: drawn } = wanted.current;
      if (sharing == null) return;
      const kinds = axisKinds(drawn);
      const pixel = { x: event.offsetX, y: event.offsetY };
      sharing.move(kinds === null ? null : chartPointAt(instance, kinds, pixel));
    });
    zr.on("globalout", () => wanted.current.presence?.move(null));
    // Drawn again, zoomed, or resized: what is drawn over the chart moves with it.
    instance.on("finished", () => {
      // Once per page: the load test measures how long opening a chart takes.
      if (performance.getEntriesByName("chart-drawn").length === 0) {
        performance.mark("chart-drawn");
      }
      for (const listener of viewListeners.current) listener();
    });
    zr.on("mousedown", (event) => {
      dragged = false;
      const at = { x: event.offsetX, y: event.offsetY };
      if (wanted.current.comments?.commenting !== true) return;
      if (!instance.containPixel({ gridIndex: 0 }, [at.x, at.y])) return;
      press = at;
    });
    zr.on("mousemove", (event) => {
      const notes = wanted.current.comments;
      if (press === null || notes === undefined) return;
      const to = { x: event.offsetX, y: event.offsetY };
      if (!dragging && Math.hypot(to.x - press.x, to.y - press.y) < DRAG_THRESHOLD) return;
      dragging = true;
      const anchor = regionAt(press, to);
      const place = anchor === null ? null : placeRegion(notes.places.axes, anchor);
      drawDraft(place?.kind === "region" ? { place } : null);
    });
    zr.on("mouseup", (event) => {
      if (press === null) return;
      const anchor = dragging ? regionAt(press, { x: event.offsetX, y: event.offsetY }) : null;
      dragged = dragging;
      press = null;
      dragging = false;
      if (!dragged) return;
      drawDraft(null);
      if (anchor !== null) wanted.current.comments?.onRegion(anchor);
    });
    // A line's points are small: in comment mode a click near one, above or below, takes it.
    zr.on("click", (event) => {
      const wasHit = hit || dragged;
      hit = false;
      dragged = false;
      const { comments: notes, option: drawn } = wanted.current;
      if (wasHit || notes?.commenting !== true) return;
      const lines = Array.isArray(drawn.series) ? drawn.series : [];
      if (lines[0]?.type !== "line") return;
      const [x, y] = [event.offsetX, event.offsetY];
      if (!instance.containPixel({ gridIndex: 0 }, [x, y])) return;
      const index = Math.round(Number(instance.convertFromPixel({ xAxisIndex: 0 }, x)));
      let nearest = { series: -1, distance: NEAR_LINE_PX };
      lines.forEach((line, at) => {
        const value = (line.data as readonly unknown[] | undefined)?.[index];
        if (typeof value !== "number" || hidden.current.has(String(line.name))) return;
        const distance = Math.abs(Number(instance.convertToPixel({ yAxisIndex: 0 }, value)) - y);
        if (distance <= nearest.distance) nearest = { series: at, distance };
      });
      if (nearest.series >= 0) notes.onPoint(notes.places.anchorAt(nearest.series, index));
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
      wanted.current.presence?.move(null);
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
        ...withAnnotations(withExploration(option, exploration, current, theme), wanted.current),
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
    // In comment mode a drag marks a range instead of panning.
    chart.current?.setOption(dragPansOption(exploration, zoomed && !commenting));
  }, [exploration, zoomed, commenting]);

  // Markers change apart from the drawing, so the zoom and the legend stay as they are.
  const marks = comments?.marks;
  const places = comments?.places;
  const markStyle = comments?.style;
  useEffect(() => {
    if (marks === undefined || places === undefined || markStyle === undefined) return;
    chart.current?.setOption({ series: marksSeries(marks, places.axes, markStyle) });
  }, [marks, places, markStyle]);

  // A thread selected in Comments brings its target into this viewer's zoomed view.
  const selectedPlace = marks?.find((mark) => mark.selected)?.place;
  useEffect(() => {
    const instance = chart.current;
    if (instance === null || selectedPlace === undefined) return;
    const position =
      selectedPlace.kind === "point"
        ? { x: selectedPlace.x, y: selectedPlace.y }
        : selectedPlace.axis === "x"
          ? { x: selectedPlace.from }
          : null;
    if (position === null) return;
    const axes = wanted.current.exploration.zoomAxes;
    const next = rangesShowing(shown.current, axes, position);
    if (sameRanges(next, shown.current)) return;
    instance.dispatchAction({
      type: "dataZoom",
      batch: axes.map(({ axis }) => ({ dataZoomId: `${axis}-slider`, ...zoomWindow(next[axis]) })),
    });
  }, [selectedPlace]);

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
    if (event.key === "Enter" && comments?.commenting === true) {
      if (point.current !== null) {
        comments.onPoint(comments.places.anchorAt(point.current.series, point.current.index));
      }
    } else if (event.key === "Escape") leave();
    else if (point.current === null && event.key.startsWith("Arrow")) readSeries(0, 0, 1);
    else if (event.key === "ArrowRight") read(series, index + 1, 1);
    else if (event.key === "ArrowLeft") read(series, index - 1, -1);
    else if (event.key === "ArrowDown") readSeries(series + 1, index, 1);
    else if (event.key === "ArrowUp") readSeries(series - 1, index, -1);
    else return;
    event.preventDefault();
  }

  /** Where another person's cursor is on this viewer's plot. */
  const toPixel = (point: ChartPoint) => {
    const kinds = axisKinds(option);
    return chart.current === null || kinds === null ? null : pixelAt(chart.current, kinds, point);
  };

  const canvasClass = [
    "chart-canvas",
    zoomed ? "chart-canvas-zoomed" : "",
    commenting ? "chart-canvas-commenting" : "",
  ]
    .filter((name) => name !== "")
    .join(" ");
  return (
    <>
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
        <div className="chart-canvas-frame">
          <div ref={container} className={canvasClass} />
          {presence == null ? null : (
            <CollaboratorCursors store={presence} toPixel={toPixel} subscribeView={subscribeView} />
          )}
        </div>
        <span id={hintId} className="visually-hidden">
          Use the left and right arrow keys to read the values, and up and down to change series.
          {commenting ? " Press Enter to comment on the value read." : ""}
        </span>
        <span className="visually-hidden" aria-live="polite">
          {spoken}
        </span>
      </div>
      {/* The markers are drawn on the canvas; this says where each one is. */}
      {marks === undefined || marks.length === 0 ? null : (
        <ul className="visually-hidden" aria-label="Comment markers">
          {marks.map((mark) => (
            <li key={mark.id}>{`Comment ${mark.number}: ${mark.place.text}`}</li>
          ))}
        </ul>
      )}
    </>
  );
}
