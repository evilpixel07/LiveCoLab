import { useMemo, useState } from "react";
import { ZoomInIcon, ZoomOutIcon } from "../components/icons";
import { EmptyState, NoMatchingRows } from "../components/states";
import type { ChartOption } from "../render/chart";
import type { ChartTheme, RenderResult } from "../render/common";
import {
  FULL_RANGES,
  canZoomIn,
  isZoomed,
  rangesOf,
  shownText,
  viewOf,
  zoomBy,
  type ZoomAxis,
  type ZoomRanges,
  type ZoomView,
} from "../render/explore";
import { ChartFigure, type FigureComments } from "./ChartFigure";
import { ChartTables } from "./ChartTables";
import { savedComparison } from "./comparison";
import { MISSING_TEXT } from "./configure";
import type { PresenceStore } from "./presenceStore";
import type { ChartState } from "./store";
import { listText } from "./versions";

// A drawn chart and its zoom, for the editor, a previewed version, and shared pages.

export type DrawResult =
  RenderResult<ChartOption> | { kind: "steps"; message: string } | { kind: "noRows" };

/** The chart, or an empty state naming the mappings it still needs or the step that failed. */
export function ChartDrawing({
  result,
  theme,
  ranges,
  onRanges,
  wheelZoom,
  names,
  clear,
  asTable,
  filterNote,
  comments,
  presence,
}: {
  result: DrawResult;
  theme: ChartTheme;
  ranges: ZoomRanges;
  onRanges: (ranges: ZoomRanges) => void;
  wheelZoom: boolean;
  /** The two datasets of a comparison. */
  names: readonly [own: string, other: string] | null;
  /** What this person can clear when the filters hide every row. */
  clear: { label: string; onClear: () => void } | null;
  /** "View as table" is on: the values instead of the picture. */
  asTable: boolean;
  /** The filters the chart is drawn with, in words, added to its description. */
  filterNote: string;
  /** Annotations on the chart's own drawing. */
  comments: FigureComments | undefined;
  /** Collaborators' cursors, on the chart's own drawing too. */
  presence: PresenceStore | null;
}) {
  if (result.kind === "noRows") {
    return (
      <NoMatchingRows onClearFilters={clear?.onClear ?? null} clearLabel={clear?.label ?? ""} />
    );
  }
  if (result.kind === "steps") {
    return (
      <EmptyState title="The data steps cannot run" headingLevel={3}>
        {`The chart cannot be drawn until the dataset’s steps are fixed. ${result.message}`}
      </EmptyState>
    );
  }
  if (result.kind === "empty") {
    return (
      <EmptyState title="Nothing to draw yet" headingLevel={3}>
        {`This chart needs ${listText(result.missing.map((m) => MISSING_TEXT[m]))} before it can be drawn.`}
      </EmptyState>
    );
  }
  if (asTable) return <ChartTables tables={[...result.tables, ...(result.beside?.tables ?? [])]} />;
  const shared = { theme, ranges, onRanges, wheelZoom };
  const described = (text: string) => (filterNote === "" ? text : `${text}. ${filterNote}`);
  const { option, exploration, beside } = result;
  const label = described(result.label);
  if (beside === undefined || names === null) {
    return (
      <ChartFigure
        option={option}
        label={label}
        exploration={exploration}
        comments={comments}
        presence={presence}
        {...shared}
      />
    );
  }
  // The same zoom in both, so they keep showing the same part of the shared scale.
  return (
    <div className="chart-pair">
      {[
        { option, label, exploration },
        { ...beside, label: described(beside.label) },
      ].map(({ option: drawn, label: text, exploration: explored }, index) => (
        <figure key={index}>
          <figcaption className="field-label">{names[index]}</figcaption>
          <ChartFigure
            option={drawn}
            label={text}
            exploration={explored}
            {...shared}
            comments={index === 0 ? comments : undefined}
            presence={index === 0 ? presence : null}
            name={`Chart values of ${names[index] ?? ""}`}
          />
        </figure>
      ))}
    </div>
  );
}

/**
 * This viewer's own zoom (AC-EXP-01-2): kept in the page only, never sent or stored. It is kept
 * as the data in view, so the same dates, numbers, or categories stay there when the data
 * changes. It starts over when none of them is left, or when the axes show something else.
 * `zoomAxes` is null while there is no chart to zoom.
 */
export function useZoom(
  { type, config }: Pick<ChartState, "type" | "config">,
  zoomAxes: readonly ZoomAxis[] | null,
): [ZoomRanges, (ranges: ZoomRanges) => void] {
  const { encoding } = config as { encoding?: { x?: unknown; y?: unknown } };
  // A bar or line chart zooms its x axis only, so another y field keeps the view.
  const zoomsY = type === "scatter" || type === "heatmap";
  // While comparing, the match field is the x axis.
  const x = savedComparison(config)?.joinColumnId ?? encoding?.x;
  const axes = JSON.stringify([type, x, zoomsY ? encoding?.y : null]);
  const [zoom, setZoom] = useState<{ axes: string; view: ZoomView } | null>(null);
  const ranges = useMemo(() => {
    if (zoom === null) return FULL_RANGES;
    if (zoom.axes !== axes) return null;
    return zoomAxes === null ? FULL_RANGES : rangesOf(zoom.view, zoomAxes);
  }, [zoom, axes, zoomAxes]);
  // Forgotten for good, so data that comes back later does not zoom the chart by itself.
  if (ranges === null) setZoom(null);
  return [
    ranges ?? FULL_RANGES,
    (next: ZoomRanges) => {
      const view = viewOf(next, zoomAxes ?? []);
      setZoom(view === null ? null : { axes, view });
    },
  ];
}

/**
 * Zoom in, zoom out, and reset, for everyone who can see the chart, and the choice to zoom with
 * the mouse wheel, which otherwise scrolls the page.
 */
export function ZoomControls({
  axes,
  ranges,
  onRanges,
  wheelZoom,
  onWheelZoom,
}: {
  axes: readonly ZoomAxis[];
  ranges: ZoomRanges;
  onRanges: (ranges: ZoomRanges) => void;
  wheelZoom: boolean;
  onWheelZoom: (on: boolean) => void;
}) {
  const zoomed = isZoomed(ranges);
  // `aria-disabled`, so a button keeps the keyboard focus when it reaches its limit.
  const button = (enabled: boolean, next: () => ZoomRanges) => ({
    type: "button" as const,
    "aria-disabled": enabled ? undefined : true,
    onClick: () => {
      if (enabled) onRanges(next());
    },
  });
  return (
    <div className="chart-zoom" role="group" aria-label="Zoom, only in your view">
      <button
        type="button"
        className="button chart-wheel-zoom"
        aria-pressed={wheelZoom}
        onClick={() => onWheelZoom(!wheelZoom)}
      >
        Zoom with wheel
      </button>
      <button
        {...button(zoomed, () => zoomBy(ranges, axes, 2))}
        className="icon-button"
        aria-label="Zoom out"
      >
        <ZoomOutIcon />
      </button>
      <button
        {...button(canZoomIn(ranges, axes), () => zoomBy(ranges, axes, 0.5))}
        className="icon-button"
        aria-label="Zoom in"
      >
        <ZoomInIcon />
      </button>
      <button {...button(zoomed, () => FULL_RANGES)} className="button">
        Reset zoom
      </button>
      {/* What is in view, for those who cannot see the axes; read with the group. */}
      <span className="visually-hidden chart-zoom-shown">{shownText(ranges, axes) ?? ""}</span>
    </div>
  );
}
