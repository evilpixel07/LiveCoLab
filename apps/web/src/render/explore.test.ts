import type { DataZoomComponentOption } from "echarts/components";
import { describe, expect, it } from "vitest";
import { renderChart } from "./chart";
import type { ChartData, ChartTheme } from "./common";
import {
  canZoomIn,
  categoryZoom,
  dragPansOption,
  FULL_RANGES,
  isZoomed,
  pointText,
  valueText,
  valueZoom,
  withExploration,
  zoomBy,
  type ZoomRanges,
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

describe("zoom ranges", () => {
  const axes = [categoryZoom("x", 41), valueZoom("y")];

  it("zooms every axis around its middle, up to its limit, and back out to everything", () => {
    const half = zoomBy(FULL_RANGES, axes, 0.5);
    expect(half).toEqual({ x: [25, 75], y: [25, 75] });
    expect(isZoomed(FULL_RANGES, axes)).toBe(false);
    expect(isZoomed(half, axes)).toBe(true);
    expect(zoomBy(half, axes, 2)).toEqual(FULL_RANGES);

    let ranges: ZoomRanges = FULL_RANGES;
    for (let step = 0; step < 20; step += 1) ranges = zoomBy(ranges, axes, 0.5);
    // Two neighbors of 41 categories are 1/40 of the axis; a number axis goes to 1%.
    expect(ranges.x[1] - ranges.x[0]).toBeCloseTo(2.5);
    expect(ranges.y[1] - ranges.y[0]).toBeCloseTo(1);
    expect(canZoomIn(half, axes)).toBe(true);
    expect(canZoomIn(ranges, axes)).toBe(false);
  });

  it("stays inside the axis when zooming out near an end", () => {
    const near: ZoomRanges = { x: [0, 20], y: [90, 100] };
    expect(zoomBy(near, axes, 2)).toEqual({ x: [0, 40], y: [80, 100] });
  });

  it("leaves axes it does not zoom alone, and has nothing to do for two categories", () => {
    expect(zoomBy(FULL_RANGES, [categoryZoom("x", 41)], 0.5).y).toEqual([0, 100]);
    const pair = [categoryZoom("x", 2)];
    expect(canZoomIn(FULL_RANGES, pair)).toBe(false);
    expect(zoomBy(FULL_RANGES, pair, 0.5)).toEqual(FULL_RANGES);
  });
});

describe("the explored option", () => {
  const zoomOf = (option: ReturnType<typeof withExploration>) =>
    option.dataZoom as (DataZoomComponentOption & { filterMode?: string })[];

  it("zooms a bar chart's categories, starting at the viewer's range, with room for a slider", () => {
    const { option, exploration } = draw("bar", { x: DAY, y: [HIGH] });
    const explored = withExploration(option, exploration, { x: [10, 60], y: [0, 100] }, THEME);
    expect(zoomOf(explored)).toMatchObject([
      { type: "inside", id: "x-inside", start: 10, end: 60, moveOnMouseMove: true },
      { type: "slider", id: "x-slider", start: 10, end: 60, filterMode: "filter" },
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
    expect(zoomOf(explored)[0]).toMatchObject({ moveOnMouseMove: false });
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
