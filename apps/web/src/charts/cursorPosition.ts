import type { ChartPoint } from "./presenceStore";

type AxisName = "x" | "y";
type AxisFinder = { xAxisIndex: number } | { yAxisIndex: number };

/** The part of an ECharts instance that converts between pixels and the chart's coordinates. */
export interface PixelConverter {
  convertToPixel(finder: AxisFinder, value: number): number | number[];
  convertFromPixel(finder: AxisFinder, value: number): number | number[];
  containPixel(finder: { gridIndex: number }, pixel: number[]): boolean;
}

/** Which of the chart's two axes list categories; the other kind holds numbers. */
export interface AxisKinds {
  x: "category" | "value";
  y: "category" | "value";
}

function firstAxis(axis: unknown): { type?: unknown } | null {
  const first: unknown = Array.isArray(axis) ? axis[0] : axis;
  return typeof first === "object" && first !== null ? first : null;
}

/** The kinds of a drawing's first x and y axes; null when it has none to place a cursor on. */
export function axisKinds(option: { xAxis?: unknown; yAxis?: unknown }): AxisKinds | null {
  const x = firstAxis(option.xAxis);
  const y = firstAxis(option.yAxis);
  if (x === null || y === null) return null;
  return {
    x: x.type === "category" ? "category" : "value",
    y: y.type === "category" ? "category" : "value",
  };
}

const finderOf = (axis: AxisName): AxisFinder =>
  axis === "x" ? { xAxisIndex: 0 } : { yAxisIndex: 0 };

function pixelOf(chart: PixelConverter, axis: AxisName, value: number): number {
  return Number(chart.convertToPixel(finderOf(axis), value));
}

/**
 * How many pixels one category takes, from category `index` to the next (or the one before, past
 * the last). ECharts rounds category positions, so a fraction of a band is worked out here.
 */
function bandOf(chart: PixelConverter, axis: AxisName, index: number): number {
  for (const other of [index + 1, index - 1]) {
    const step = (pixelOf(chart, axis, other) - pixelOf(chart, axis, index)) * (other - index);
    if (Number.isFinite(step) && step !== 0) return step;
  }
  return Number.NaN;
}

/** Six significant digits: plenty for a cursor, and short on the wire. */
const short = (value: number) => Number(value.toPrecision(6));

/**
 * Where a pixel of the plot is in the chart's coordinates: a value on a number axis, and on a
 * category axis the category's index plus the fraction of its band. Null outside the plot.
 */
export function chartPointAt(
  chart: PixelConverter,
  kinds: AxisKinds,
  pixel: { x: number; y: number },
): ChartPoint | null {
  if (!chart.containPixel({ gridIndex: 0 }, [pixel.x, pixel.y])) return null;
  const along = (axis: AxisName): number => {
    const at = pixel[axis];
    const value = Number(chart.convertFromPixel(finderOf(axis), at));
    if (kinds[axis] === "value") return value;
    const index = Math.round(value);
    const band = bandOf(chart, axis, index);
    return Number.isNaN(band) ? index : index + (at - pixelOf(chart, axis, index)) / band;
  };
  const x = along("x");
  const y = along("y");
  return Number.isFinite(x) && Number.isFinite(y) ? { x: short(x), y: short(y) } : null;
}

/** Where a point in the chart's coordinates is on this viewer's plot; null when not in view. */
export function pixelAt(
  chart: PixelConverter,
  kinds: AxisKinds,
  point: ChartPoint,
): { x: number; y: number } | null {
  const along = (axis: AxisName): number => {
    const value = point[axis];
    if (kinds[axis] === "value") return pixelOf(chart, axis, value);
    const index = Math.round(value);
    const band = bandOf(chart, axis, index);
    return pixelOf(chart, axis, index) + (Number.isNaN(band) ? 0 : (value - index) * band);
  };
  const x = along("x");
  const y = along("y");
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return chart.containPixel({ gridIndex: 0 }, [x, y]) ? { x, y } : null;
}
