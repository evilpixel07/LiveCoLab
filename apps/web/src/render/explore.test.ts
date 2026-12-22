import type { DataZoomComponentOption } from "echarts/components";
import { describe, expect, it } from "vitest";
import { renderChart } from "./chart";
import type { ChartData, ChartTheme } from "./common";
import {
  canZoomIn,
  dragPansOption,
  FULL_RANGES,
  isZoomed,
  numberAxis,
  pointText,
  rangesOf,
  rangesShowing,
  sameRanges,
  shownRanges,
  shownText,
  valueText,
  viewOf,
  withExploration,
  zoomBy,
  type ZoomAxis,
  type ZoomRanges,
  type ZoomView,
} from "./explore";

// Zoom ranges and what tooltips say, apart from the drawing (EXP-01, EXP-02).

const THEME: ChartTheme = {
  palette: ["#4F46C8", "#087F8C", "#B45309", "#B72D68", "#2563A6"],
  text: "#555D74",
  gridline: "#DFE3ED",
  surface: "#FFFFFF",
  font: "Inter",
};
const [DAY, HIGH, WIND, PLACE] = ["day", "high", "wind", "place"].map(
  (_, index) => `00000000-0000-4000-8000-00000000000${index + 1}`,
) as [string, string, string, string];

const DATA: ChartData = {
  columns: [
    { id: DAY, name: "Date", type: "date" },
    { id: HIGH, name: "Max temperature", type: "number", unit: "°C" },
    { id: WIND, name: "Max wind speed", type: "number", unit: "km/h" },
    { id: PLACE, name: "Place", type: "string" },
  ],
  rows: (
    [
      ["2026-10-01", 10.5, 20, "Paris"],
      ["2026-10-01", 12.5, 10, "Cairo"],
      ["2026-10-02", null, 30, "Paris"],
      ["2026-10-03", 11, 25, "Paris"],
    ] as const
  ).map(([day, high, wind, place], index) => ({
    id: `row-${index}`,
    data: { [DAY]: day, [HIGH]: high, [WIND]: wind, [PLACE]: place },
  })),
};

function draw(type: "bar" | "line" | "scatter" | "heatmap", encoding: object) {
  const result = renderChart(type, { encoding }, DATA, THEME, { animation: false });
  if (result.kind !== "chart") throw new Error(JSON.stringify(result));
  return result;
}

/** A category axis of these labels, whose IDs are the labels unless given. */
const names = (labels: readonly string[], ids: readonly string[] = labels): ZoomAxis => ({
  axis: "x",
  kind: "category",
  categories: labels.map((label, index) => ({ id: ids[index] ?? label, label })),
});
const DAYS = Array.from({ length: 41 }, (_, index) => `day ${index}`);

describe("zoom ranges", () => {
  // Numbers from 0 to 100 are drawn from -5 to 105.
  const axes = [names(DAYS), numberAxis("y", [40, 0, 100])];

  it("zooms every axis around its middle, up to its limit, and back out to everything", () => {
    const half = zoomBy(FULL_RANGES, axes, 0.5);
    expect(half).toEqual({ x: [10, 30], y: [22.5, 77.5] });
    expect(isZoomed(FULL_RANGES)).toBe(false);
    expect(isZoomed(half)).toBe(true);
    expect(canZoomIn(half, axes)).toBe(true);
    expect(zoomBy(half, axes, 2)).toEqual(FULL_RANGES);

    let ranges: ZoomRanges = FULL_RANGES;
    for (let step = 0; step < 20; step += 1) ranges = zoomBy(ranges, axes, 0.5);
    // Two neighboring categories, and a hundredth of the numbers.
    expect((ranges.x?.[1] ?? 0) - (ranges.x?.[0] ?? 0)).toBe(1);
    expect((ranges.y?.[1] ?? 0) - (ranges.y?.[0] ?? 0)).toBeCloseTo(1.1);
    expect(canZoomIn(ranges, axes)).toBe(false);
    // Zooming out always shows more, whatever the rounding to whole categories.
    for (let step = 0; step < 8; step += 1) ranges = zoomBy(ranges, axes, 2);
    expect(ranges).toEqual(FULL_RANGES);
  });

  it("shows everything again after as many steps out as in", () => {
    for (let count = 3; count < 60; count += 1) {
      const axis = [names(DAYS.concat(DAYS).slice(0, count))];
      const twice = zoomBy(zoomBy(FULL_RANGES, axis, 0.5), axis, 0.5);
      expect(zoomBy(zoomBy(twice, axis, 2), axis, 2), String(count)).toEqual(FULL_RANGES);
    }
  });

  it("stays inside the axis when zooming out near an end", () => {
    expect(zoomBy({ x: [0, 8], y: [94, 105] }, axes, 2)).toEqual({ x: [0, 16], y: [83, 105] });
  });

  it("has nothing to zoom on two categories, or on one number", () => {
    for (const axis of [names(["a", "b"]), numberAxis("x", [3, 3]), numberAxis("x", [])]) {
      expect(canZoomIn(FULL_RANGES, [axis])).toBe(false);
      expect(zoomBy(FULL_RANGES, [axis], 0.5)).toEqual(FULL_RANGES);
    }
  });

  it("reads the ranges a chart shows, and tells equal ones apart from rounding", () => {
    const shown = [
      { id: "x-slider", start: 25, end: 50, startValue: 10, endValue: 20 },
      { id: "y-slider", start: 0, end: 100, startValue: -5, endValue: 105 },
    ];
    expect(shownRanges(shown, axes)).toEqual({ x: [10, 20], y: null });
    expect(sameRanges({ x: null, y: [1, 2] }, { x: null, y: [1, 2 + 1e-9] })).toBe(true);
    expect(sameRanges({ x: null, y: [1, 2] }, { x: null, y: [1, 2.1] })).toBe(false);
    expect(sameRanges({ x: null, y: [1, 2] }, FULL_RANGES)).toBe(false);
  });
});

describe("keeping the same data in view after a live update", () => {
  const dates = (from: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      new Date(Date.parse(from) + index * 86_400_000).toISOString().slice(0, 10),
    );
  const firstQuarter = dates("2026-01-01", 90);
  const view = (axis: ZoomAxis, range: [number, number]): ZoomView => {
    const made = viewOf({ ...FULL_RANGES, [axis.axis]: range }, [axis]);
    if (made === null) throw new Error("not zoomed");
    return made;
  };
  /** March, from day 59 of the year on. */
  const march = view(names(firstQuarter), [59, 89]);

  it("keeps March in view when April is added after it, or a year before it", () => {
    expect(rangesOf(march, [names(dates("2026-01-01", 120))])?.x).toEqual([59, 89]);
    expect(rangesOf(march, [names(dates("2025-01-01", 485))])?.x).toEqual([424, 454]);
  });

  it("is cut to the days that are left, and is gone with the last one", () => {
    // Up to March 10.
    expect(rangesOf(march, [names(dates("2026-01-01", 69))])?.x).toEqual([59, 68]);
    // Only March 1 is left: shown with its neighbor, the smallest view.
    expect(rangesOf(march, [names(dates("2026-01-01", 60))])?.x).toEqual([58, 59]);
    expect(rangesOf(march, [names(dates("2026-01-01", 59))])).toBeNull();
    expect(rangesOf(march, [names([])])).toBeNull();
  });

  it("follows rows by ID when they move or are renamed, and by label when all IDs are new", () => {
    const rows = view(names(["a", "b", "b", "d"], ["1", "2", "3", "4"]), [1, 2]);
    // Row 2 was renamed, and rows were added before it and between the two.
    const changed = names(["new", "a", "B!", "new", "b", "d"], ["9", "1", "2", "8", "3", "4"]);
    expect(rangesOf(rows, [changed])?.x).toEqual([2, 4]);
    const replaced = names(["z", "a", "b", "d", "e"], ["5", "6", "7", "8", "9"]);
    expect(rangesOf(rows, [replaced])?.x).toEqual([2, 3]);
  });

  it("keeps numbers where they are, cut to the axis, until no data reaches them", () => {
    const numbers = view(numberAxis("x", [0, 100]), [40, 60]);
    expect(rangesOf(numbers, [numberAxis("x", [0, 1000])])?.x).toEqual([40, 60]);
    expect(rangesOf(numbers, [numberAxis("x", [50, 150])])?.x).toEqual([45, 60]);
    expect(rangesOf(numbers, [numberAxis("x", [61, 100])])).toBeNull();
    expect(rangesOf(numbers, [numberAxis("x", [])])).toBeNull();
  });

  it("has no view to keep while everything is shown, so new data shows up", () => {
    expect(viewOf(FULL_RANGES, [names(DAYS)])).toBeNull();
  });
});

describe("the explored option", () => {
  const zoomOf = (option: ReturnType<typeof withExploration>) =>
    option.dataZoom as (DataZoomComponentOption & { filterMode?: string })[];

  it("zooms a bar chart's categories, starting at the viewer's range, with room for a slider", () => {
    const { option, exploration } = draw("bar", { x: DAY, y: [HIGH] });
    const explored = withExploration(option, exploration, { x: [0, 1], y: null }, THEME);
    expect(zoomOf(explored)).toMatchObject([
      { type: "inside", id: "x-inside", startValue: 0, endValue: 1, moveOnMouseMove: true },
      { type: "slider", id: "x-slider", startValue: 0, endValue: 1, filterMode: "weakFilter" },
    ]);
    expect(explored.grid.bottom).toBe(92);
    expect(explored.tooltip.trigger).toBe("item");
    const line = draw("line", { x: DAY, y: [HIGH] });
    expect(withExploration(line.option, line.exploration, FULL_RANGES, THEME).tooltip.trigger).toBe(
      "axis",
    );
  });

  it("zooms both axes of a scatter plot without filtering points, and pans only once zoomed", () => {
    const { option, exploration } = draw("scatter", { x: WIND, y: [HIGH] });
    const explored = withExploration(option, exploration, FULL_RANGES, THEME);
    expect(zoomOf(explored).map((zoom) => [zoom.id, zoom.filterMode])).toEqual([
      ["x-inside", "none"],
      ["x-slider", "none"],
      ["y-inside", "none"],
      ["y-slider", "none"],
    ]);
    expect(zoomOf(explored)[0]).toMatchObject({
      start: 0,
      end: 100,
      moveOnMouseMove: false,
    });
    expect(dragPansOption(exploration, true).dataZoom).toMatchObject([
      { id: "x-inside", moveOnMouseMove: true },
      { id: "y-inside", moveOnMouseMove: true },
    ]);
  });

  it("leaves out an axis with nothing to zoom", () => {
    const { option, exploration } = draw("heatmap", { x: DAY, y: [PLACE], value: HIGH });
    const explored = withExploration(option, exploration, FULL_RANGES, THEME);
    // Three dates, but only two places.
    expect(zoomOf(explored).map((zoom) => zoom.id)).toEqual(["x-inside", "x-slider"]);
  });
});

describe("what a point stands for", () => {
  it("knows each bar of unaggregated data by its row, and each combined one by its label", () => {
    const categories = (encoding: object) => {
      const axis = draw("bar", encoding).exploration.zoomAxes[0];
      return axis?.kind === "category" ? axis.categories.map(({ id }) => id) : null;
    };
    expect(categories({ x: DAY, y: [HIGH] })).toEqual(["row-0", "row-1", "row-2", "row-3"]);
    expect(categories({ x: DAY, y: [HIGH], aggregate: "sum" })).toEqual([
      "2026-10-01",
      "2026-10-02",
      "2026-10-03",
    ]);
  });

  it("gives a bar its category, series, value, and unit, and nothing for an empty one", () => {
    const { exploration } = draw("bar", { x: DAY, y: [HIGH, WIND] });
    expect(exploration.describe(1, 2)).toEqual({
      title: "Date: 2026-10-02",
      values: [{ name: "Max wind speed", value: 30, unit: "km/h" }],
    });
    expect(exploration.describe(0, 2)).toBeNull();
    expect(exploration.describe(5, 0)).toBeNull();
  });

  it("keeps the unit of an aggregated value, except for a count", () => {
    const average = draw("line", { x: DAY, y: [HIGH], aggregate: "avg" });
    expect(average.exploration.describe(0, 0)?.values).toEqual([
      { name: "Max temperature", value: 11.5, unit: "°C" },
    ]);
    const count = draw("line", { x: DAY, y: [HIGH], aggregate: "count" });
    expect(count.exploration.describe(0, 0)?.values[0]).toEqual({
      name: "Max temperature",
      value: 2,
      unit: undefined,
    });
  });

  it("gives a scatter point both of its fields, under its series", () => {
    const { exploration } = draw("scatter", { x: WIND, y: [HIGH], series: PLACE });
    expect(exploration.describe(1, 0)).toEqual({
      title: "Cairo",
      values: [
        { name: "Max wind speed", value: 10, unit: "km/h" },
        { name: "Max temperature", value: 12.5, unit: "°C" },
      ],
    });
  });

  it("gives a heatmap cell both categories and its value", () => {
    const { exploration } = draw("heatmap", { x: DAY, y: [PLACE], value: HIGH });
    const info = exploration.describe(0, 1);
    expect(info).toEqual({
      title: "2026-10-03 · Paris",
      values: [{ name: "Max temperature", value: 11, unit: "°C" }],
    });
    if (info !== null) expect(pointText(info)).toBe("2026-10-03 · Paris. Max temperature: 11 °C");
  });

  it("writes values without rounding noise, and units the way they are read", () => {
    const text = (value: number, unit?: string) => valueText({ name: "", value, unit });
    expect(text(0.1 + 0.2)).toBe(new Intl.NumberFormat().format(0.3));
    expect(text(180, "°")).toBe("180°");
    expect(text(40, "%")).toBe("40%");
    expect(text(5, "mm")).toBe("5 mm");
    expect(text(5, "")).toBe("5");
  });
});

describe("the arrow keys outside a zoomed view", () => {
  const categories: ZoomAxis = {
    axis: "x",
    kind: "category",
    categories: Array.from({ length: 10 }, (_, index) => ({ id: `c${index}`, label: `${index}` })),
  };
  const numbers: ZoomAxis = { axis: "y", kind: "number", data: [0, 100] };

  it("moves the view, at its size, just far enough to show the point", () => {
    const ranges: ZoomRanges = { x: [2, 4], y: [20, 40] };
    const axes = [categories, numbers];
    expect(rangesShowing(ranges, axes, { x: 6 }).x).toEqual([4, 6]);
    expect(rangesShowing(ranges, axes, { x: 0 }).x).toEqual([0, 2]);
    // A number axis leaves some room around the point.
    const up = rangesShowing(ranges, axes, { x: 3, y: 50 });
    expect(up.x).toEqual([2, 4]);
    expect(up.y?.[0]).toBeCloseTo(31);
    expect(up.y?.[1]).toBeCloseTo(51);
  });

  it("keeps a view that already shows the point, and an axis shown whole", () => {
    const ranges: ZoomRanges = { x: [2, 4], y: null };
    expect(rangesShowing(ranges, [categories, numbers], { x: 3, y: 99 })).toEqual(ranges);
    // Past the end of the axis, the view stops at the end.
    expect(rangesShowing({ x: [6, 8], y: null }, [categories], { x: 12 }).x).toEqual([7, 9]);
  });

  it("says what a zoomed view shows, for those who cannot see the axes", () => {
    const axes = [categories, numbers];
    expect(shownText({ x: null, y: null }, axes)).toBeNull();
    expect(shownText({ x: [2, 4.4], y: null }, axes)).toBe("Showing 2 to 4.");
    expect(shownText({ x: [0, 9], y: [12.345, 50] }, axes)).toBe(
      "Showing 0 to 9, and 12.35 to 50 on the y axis.",
    );
  });
});
