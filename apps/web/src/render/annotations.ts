import type { AnnotationAnchor, CellValue } from "@livecolab/shared";
import type { CustomSeriesOption } from "echarts/charts";
import type { ChartOption } from "./chart";
import { label, type ChartData } from "./common";
import { valueText } from "./explore";

// Annotations on a drawn chart (EXP-05, PRD D54): where each anchor is in the drawing, the anchor
// a point of the drawing makes, and the numbered markers and shaded ranges, drawn as one custom
// series above the chart's own marks.

export type PointAnchor = Extract<AnnotationAnchor, { kind: "point" | "category" }>;
export type RegionAnchor = Extract<AnnotationAnchor, { kind: "region" }>;
export type AxisName = "x" | "y";

/** An axis of the drawing: its categories in order, or numbers. */
export type PlaceAxis =
  | { kind: "category"; name: string; labels: readonly string[] }
  | { kind: "number"; name: string; unit?: string | undefined };

/**
 * Where an anchor is drawn, in the drawing's coordinates (a category's place or a number), with
 * what it marks in words.
 */
export type MarkPlace =
  | { kind: "point"; x: number; y: number; text: string }
  | { kind: "region"; axis: AxisName; from: number; to: number; text: string };

/** What a drawing knows about the annotations it can show. */
export interface AnnotationPlaces {
  axes: Readonly<Record<AxisName, PlaceAxis>>;
  /** The anchor a click or Enter on this point makes; null where it cannot take one. */
  anchorAt(seriesIndex: number, dataIndex: number): PointAnchor | null;
  /** Where the anchor is drawn now; null when these settings and rows cannot show it. */
  place(anchor: AnnotationAnchor): MarkPlace | null;
}

/**
 * The series a point belongs to, as stored in its anchor (D54): the y column and the series
 * value of a split chart. A heatmap's cells name the value column, and for a category also the
 * y column and the row of cells.
 */
export function seriesKey(parts: readonly (string | null)[]): string {
  return JSON.stringify(parts);
}

export function seriesParts(key: string): readonly (string | null)[] | null {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.every((p) => p === null || typeof p === "string")
      ? (parts as (string | null)[])
      : null;
  } catch {
    return null;
  }
}

/** A cell value an anchor can name: not empty. */
export function anchorValue(value: CellValue | undefined): string | number | boolean | null {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "number" && !Number.isFinite(value) ? null : value;
}

function numberText(axis: PlaceAxis, value: number): string {
  return valueText({ value, unit: axis.kind === "number" ? axis.unit : undefined });
}

/** Where a region is on its axis; null when the axis does not have its ends. */
export function placeRegion(
  axes: AnnotationPlaces["axes"],
  { axis: name, from, to }: RegionAnchor,
): MarkPlace | null {
  const axis = axes[name];
  if (axis.kind === "number") {
    if (typeof from !== "number" || typeof to !== "number") return null;
    const [low, high] = from <= to ? [from, to] : [to, from];
    return {
      kind: "region",
      axis: name,
      from: low,
      to: high,
      text: `${axis.name} from ${numberText(axis, low)} to ${numberText(axis, high)}`,
    };
  }
  const start = axis.labels.indexOf(String(from));
  const end = axis.labels.lastIndexOf(String(to));
  if (start < 0 || end < 0) return null;
  const [low, high] = start <= end ? [start, end] : [end, start];
  const ends = [axis.labels[low] ?? "", axis.labels[high] ?? ""];
  return {
    kind: "region",
    axis: name,
    from: low,
    to: high,
    text: low === high ? `${axis.name} ${ends[0]}` : `${axis.name} from ${ends[0]} to ${ends[1]}`,
  };
}

/** Rounds a number dragged to on an axis to 4 significant digits, as the axis labels read. */
function rounded(value: number): number {
  return Number(value.toPrecision(4));
}

/**
 * The region between two places on an axis (category positions or numbers), as a drag gives
 * them; null when it is empty or the categories cannot be named.
 */
export function regionFrom(
  axes: AnnotationPlaces["axes"],
  name: AxisName,
  a: number,
  b: number,
): RegionAnchor | null {
  const axis = axes[name];
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (axis.kind === "number") {
    const [from, to] = [rounded(Math.min(a, b)), rounded(Math.max(a, b))];
    return from === to ? null : { kind: "region", axis: name, from, to };
  }
  const last = axis.labels.length - 1;
  const at = (value: number) => Math.min(last, Math.max(0, Math.round(value)));
  const from = axis.labels[at(Math.min(a, b))];
  const to = axis.labels[at(Math.max(a, b))];
  if (from === undefined || to === undefined || from === "" || to === "") return null;
  return { kind: "region", axis: name, from, to };
}

/** Puts the region handling in front of a drawing's own point lookup. */
export function makePlaces(
  axes: AnnotationPlaces["axes"],
  anchorAt: AnnotationPlaces["anchorAt"],
  placePoint: (anchor: PointAnchor) => MarkPlace | null,
): AnnotationPlaces {
  return {
    axes,
    anchorAt,
    place: (anchor) => (anchor.kind === "region" ? placeRegion(axes, anchor) : placePoint(anchor)),
  };
}

/** Why an annotation that is not orphaned has no marker. */
export type HiddenReason = "filters" | "settings";

/**
 * Why an anchor cannot be drawn: the filters hide its row or category (`rows` are those drawn,
 * `allRows` those before any filter), or the chart's settings do not show it.
 */
export function hiddenReason(anchor: AnnotationAnchor, data: ChartData): HiddenReason {
  const all = data.allRows ?? data.rows;
  const drawn = new Set(data.rows.map((row) => row.id));
  if (anchor.kind === "point") {
    return all.some((row) => row.id === anchor.rowId) && !drawn.has(anchor.rowId)
      ? "filters"
      : "settings";
  }
  if (anchor.kind === "category") {
    const wanted = label(anchor.value);
    const having = all.filter((row) => label(row.data[anchor.columnId]) === wanted);
    return having.length > 0 && having.every((row) => !drawn.has(row.id)) ? "filters" : "settings";
  }
  return "settings";
}

/** One marker or shaded range to draw. */
export interface Mark {
  id: string;
  number: number;
  place: MarkPlace;
  selected: boolean;
  resolved: boolean;
}

/** The colors and font of the markers, from the design tokens. */
export interface MarkStyle {
  accent: string;
  muted: string;
  onAccent: string;
  surface: string;
  font: string;
}

/** The IDs of the series that draw the pins, above the chart, and the ranges, under its marks. */
export const MARKS_SERIES_ID = "annotations";
export const RANGES_SERIES_ID = "annotation-ranges";
export const MARK_SERIES_IDS: ReadonlySet<string> = new Set([MARKS_SERIES_ID, RANGES_SERIES_ID]);

/** A range being dragged out, drawn dashed, before it has a comment. */
export interface DraftRegion {
  place: Extract<MarkPlace, { kind: "region" }>;
}

type Item = { kind: "mark"; mark: Mark } | { kind: "draft"; place: DraftRegion["place"] };

/** The other axis of a region, whole: every category, or no number so its scale is unchanged. */
function wholeAxis(axis: PlaceAxis): [number, number] {
  return axis.kind === "category" ? [0, Math.max(0, axis.labels.length - 1)] : [NaN, NaN];
}

/**
 * An item's place as `[x0, x1, y0, y1]`. The zoom keeps an item while any of its x (or y)
 * values is in view, or when it spans the whole view (`weakFilter`).
 */
function valueOf(place: MarkPlace, axes: AnnotationPlaces["axes"]): number[] {
  if (place.kind === "point") return [place.x, place.x, place.y, place.y];
  const span = [place.from, place.to];
  return place.axis === "x" ? [...span, ...wholeAxis(axes.y)] : [...wholeAxis(axes.x), ...span];
}

const PIN_RADIUS = 11;
const PIN_STEM = 10;

/**
 * The series that draw `marks` and `draft`: shaded ranges with their numbers under the
 * chart's marks, so those stay readable, and a numbered pin over each point above them, never
 * cut off at the plot's edge. Selected ones are drawn stronger, with a ring around the target.
 * Each element's name is its annotation's ID, which a click on it reports.
 */
export function marksSeries(
  marks: readonly Mark[],
  axes: AnnotationPlaces["axes"],
  style: MarkStyle,
  draft: DraftRegion | null = null,
): CustomSeriesOption[] {
  const of = (kind: MarkPlace["kind"]) =>
    marks.filter((mark) => mark.place.kind === kind).map((mark): Item => ({ kind: "mark", mark }));
  const ranges = [
    ...of("region"),
    ...(draft === null ? [] : [{ kind: "draft", place: draft.place } as Item]),
  ];
  return [
    layer(RANGES_SERIES_ID, 1, ranges, axes, style),
    layer(MARKS_SERIES_ID, 10, of("point"), axes, style),
  ];
}

function layer(
  id: string,
  z: number,
  items: readonly Item[],
  axes: AnnotationPlaces["axes"],
  style: MarkStyle,
): CustomSeriesOption {
  const font = (size: number) => `600 ${size}px ${style.font}`;
  return {
    type: "custom",
    id,
    name: "Comments",
    z,
    // Ranges are cut to the plot below; a pin may stand above its top.
    clip: false,
    encode: { x: [0, 1], y: [2, 3] },
    tooltip: { show: false },
    data: items.map((item) => ({
      name: item.kind === "mark" ? item.mark.id : "",
      value: valueOf(item.kind === "mark" ? item.mark.place : item.place, axes),
    })),
    renderItem: (params, api) => {
      const item = items[params.dataIndex];
      const grid = params.coordSys as unknown as {
        x: number;
        y: number;
        width: number;
        height: number;
      };
      if (item === undefined) return null;
      const place = item.kind === "mark" ? item.mark.place : item.place;
      const mark = item.kind === "mark" ? item.mark : null;
      const color = mark?.resolved === true ? style.muted : style.accent;
      if (place.kind === "point") {
        const [px = 0, py = 0] = api.coord([place.x, place.y]);
        // Out of this viewer's zoomed view.
        const inside = (value: number, start: number, size: number) =>
          value >= start - 0.5 && value <= start + size + 0.5;
        if (!inside(px, grid.x, grid.width) || !inside(py, grid.y, grid.height)) return null;
        const top = py - PIN_STEM - PIN_RADIUS;
        const selected = mark?.selected === true;
        return {
          type: "group",
          name: mark?.id ?? "",
          children: [
            ...(selected
              ? // The target ringed, with a halo so the ring shows on a mark of its color too.
                [6, 3].map((lineWidth, at) => ({
                  type: "circle" as const,
                  shape: { cx: px, cy: py, r: 9 },
                  style: { fill: "none", stroke: at === 0 ? style.surface : color, lineWidth },
                }))
              : []),
            {
              type: "line" as const,
              shape: { x1: px, y1: py, x2: px, y2: top },
              style: { stroke: color, lineWidth: 2 },
            },
            {
              type: "circle" as const,
              shape: { cx: px, cy: top, r: selected ? PIN_RADIUS + 3 : PIN_RADIUS },
              style: { fill: color, stroke: style.surface, lineWidth: 2 },
              cursor: "pointer",
            },
            {
              type: "text" as const,
              style: {
                x: px,
                y: top,
                text: String(mark?.number ?? ""),
                fill: style.onAccent,
                font: font(selected ? 13 : 12),
                align: "center" as const,
                verticalAlign: "middle" as const,
              },
              cursor: "pointer",
            },
          ],
        };
      }
      // Whole categories: from the start of the first band to the end of the last.
      const edge = (axis: AxisName, value: number, side: -1 | 1) => {
        const point = axis === "x" ? [value, 0] : [0, value];
        const at = api.coord(point)[axis === "x" ? 0 : 1] ?? 0;
        if (axes[axis].kind === "number") return at;
        const size = api.size?.(axis === "x" ? [1, 0] : [0, 1]);
        const band = Math.abs((Array.isArray(size) ? size[axis === "x" ? 0 : 1] : size) ?? 0);
        return at + (side * band) / 2;
      };
      const clamp = (value: number, low: number, high: number) =>
        Math.min(high, Math.max(low, value));
      let [x0, x1, y0, y1] = [grid.x, grid.x + grid.width, grid.y, grid.y + grid.height];
      if (place.axis === "x") {
        const a = edge("x", place.from, -1);
        const b = edge("x", place.to, 1);
        [x0, x1] = [clamp(Math.min(a, b), x0, x1), clamp(Math.max(a, b), x0, x1)];
      } else {
        // On a number axis the higher value is nearer the top.
        const a = edge("y", place.from, axes.y.kind === "number" ? 1 : -1);
        const b = edge("y", place.to, axes.y.kind === "number" ? -1 : 1);
        [y0, y1] = [clamp(Math.min(a, b), y0, y1), clamp(Math.max(a, b), y0, y1)];
      }
      if (x1 - x0 < 1 || y1 - y0 < 1) return null;
      const selected = mark?.selected === true;
      const area = {
        type: "rect" as const,
        shape: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
        style: {
          fill: `${color}${selected ? "3D" : "1F"}`,
          stroke: mark === null || selected ? color : "none",
          lineWidth: 2,
          lineDash: mark === null ? [4, 4] : undefined,
        },
        cursor: mark === null ? "default" : "pointer",
        silent: mark === null,
      };
      if (mark === null) return area;
      const text = String(mark.number);
      const badge = { x: x0 + 4, y: y0 + 4, width: 12 + text.length * 7, height: 18 };
      return {
        type: "group",
        name: mark.id,
        children: [
          area,
          {
            type: "rect" as const,
            shape: { ...badge, r: 9 },
            style: { fill: color },
            cursor: "pointer",
          },
          {
            type: "text" as const,
            style: {
              x: badge.x + badge.width / 2,
              y: badge.y + badge.height / 2,
              text,
              fill: style.onAccent,
              font: font(12),
              align: "center" as const,
              verticalAlign: "middle" as const,
            },
            cursor: "pointer",
          },
        ],
      };
    },
  };
}

/**
 * The chart with its markers above its own marks. The legend keeps listing the chart's own
 * series only.
 */
export function withMarks(option: ChartOption, series: readonly CustomSeriesOption[]): ChartOption {
  const own = Array.isArray(option.series) ? option.series : option.series ? [option.series] : [];
  const legend =
    option.legend === undefined || Array.isArray(option.legend)
      ? option.legend
      : { ...option.legend, data: own.map((s) => String(s.name ?? "")) };
  return {
    ...option,
    ...(legend === undefined ? {} : { legend }),
    series: [...own, ...series],
  } as ChartOption;
}
