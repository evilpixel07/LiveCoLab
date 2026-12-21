import type { CellValue } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { renderChart, type ChartOption } from "./chart";
import type { ChartData, ChartTheme, ComparisonLayer } from "./common";
import { alignSlots, isOrdered, matchCounts, sharedAxis, slotsOf } from "./compare";

const THEME: ChartTheme = {
  palette: ["#4F46C8", "#087F8C", "#B45309", "#B72D68", "#2563A6"],
  text: "#555D74",
  gridline: "#DFE3ED",
  surface: "#FFFFFF",
  font: "Inter",
};

const DAY = { id: "day", name: "Day", type: "date" };
const VISITS = { id: "visits", name: "Visits", type: "number", unit: "people" };
const REGION = { id: "region", name: "Region", type: "string" };
const PERIOD = { id: "period", name: "Period", type: "date" };
const PLAN = { id: "plan", name: "Plan", type: "number" };
const AREA = { id: "area", name: "Area", type: "string" };

type Row = ChartData["rows"][number];
const rowsOf = (ids: string[], cells: CellValue[][], prefix: string): Row[] =>
  cells.map((values, index) => ({
    id: `${prefix}${index}`,
    data: Object.fromEntries(ids.map((id, at) => [id, values[at] ?? null])),
  }));

const OWN = rowsOf(
  ["day", "visits", "region"],
  [
    ["2026-01-01", 10, "North"],
    ["2026-01-02", 20, "South"],
    ["2026-01-04", 40, "North"],
  ],
  "a",
);
const OTHER = rowsOf(
  ["period", "plan", "area"],
  [
    ["2026-01-02", 200, "South"],
    ["2026-01-03", 300, "East"],
    ["2026-01-04", 400, "North"],
  ],
  "b",
);

function layer(overrides: Partial<ComparisonLayer> = {}): ComparisonLayer {
  return {
    names: ["Actuals", "Budget"],
    layout: "overlay",
    join: DAY,
    otherJoin: PERIOD,
    y: [PLAN],
    rows: OTHER,
    ...overrides,
  };
}

const CONFIG = { encoding: { x: "day", y: ["visits"] } };

interface Plotted {
  name: string;
  data: unknown[];
  itemStyle: { color: string; decal?: unknown };
  lineStyle?: { type: string };
  symbol?: string;
  stack?: string;
}

// Column IDs are UUIDs in stored settings, which the settings are checked against.
const UUIDS: Record<string, string> = Object.fromEntries(
  ["day", "visits", "region", "visits2"].map((id, index) => [
    id,
    `00000000-0000-4000-8000-00000000000${index}`,
  ]),
);
/** `value` with the chart's own short column IDs written as UUIDs. */
function withUuids<T>(value: T): T {
  const text = JSON.stringify(value).replace(
    /"(day|visits2|visits|region)"/g,
    (_, id: string) => `"${UUIDS[id] ?? ""}"`,
  );
  return JSON.parse(text) as T;
}

function draw(
  type: Parameters<typeof renderChart>[0],
  comparison: ComparisonLayer,
  config: object = CONFIG,
  rows = OWN,
  columns = [DAY, VISITS, REGION],
) {
  const result = renderChart(
    type,
    withUuids(config),
    withUuids({ columns, rows, comparison }),
    THEME,
    { animation: false },
  );
  if (result.kind !== "chart") throw new Error(JSON.stringify(result));
  return result;
}
const seriesOf = (option: ChartOption) => option.series as Plotted[];
const axes = (option: ChartOption) => ({
  x: (option.xAxis as { data?: unknown[] }).data,
  y: option.yAxis as { min?: number; max?: number; interval?: number },
});

describe("lining up two datasets", () => {
  const slots = (...values: CellValue[]) =>
    slotsOf(
      values.map((value, index) => ({ id: String(index), data: { v: value } })),
      "v",
      false,
    ).slots;
  const align = (own: CellValue[], other: CellValue[], ordered: boolean) =>
    alignSlots(slots(...own), slots(...other), ordered).map(({ label }) => label);

  it("puts the dates or numbers only one has where they belong, up or down", () => {
    expect(align([1, 3, 10], [2, 10, 11, 0], true)).toEqual(["0", "1", "2", "3", "10", "11"]);
    expect(align([10, 3, 1], [2, 11], true)).toEqual(["11", "10", "3", "2", "1"]);
    expect(align([], [2, 1], true)).toEqual(["1", "2"]);
    expect(align([1, 2, null], [3], true)).toEqual(["1", "2", "3", "(blank)"]);
  });

  it("keeps the chart's own order for text and unsorted values, after what they follow", () => {
    expect(align(["Jan", "Mar"], ["Jan", "Feb", "Mar", "Apr"], false)).toEqual([
      "Jan",
      "Feb",
      "Mar",
      "Apr",
    ]);
    expect(align(["b", "a"], ["x", "a", "y"], false)).toEqual(["x", "b", "a", "y"]);
    expect(align([3, 1, 2], [4, 1], true)).toEqual(["4", "3", "1", "2"]);
  });

  it("matches repeated values one by one when every row has its own place", () => {
    const row = (id: string, v: string) => ({ id, data: { v } });
    const own = slotsOf([row("a1", "x"), row("a2", "x")], "v", true).slots;
    const other = slotsOf([row("b1", "x"), row("b2", "x"), row("b3", "x")], "v", true).slots;
    expect(alignSlots(own, other, false).map(({ id }) => id)).toEqual(["a1", "a2", "b3"]);
  });

  it("counts the values both have, and those only one has", () => {
    expect(matchCounts(OWN, layer())).toEqual({ both: 2, onlyMain: 1, onlyOther: 1 });
    expect(isOrdered(DAY, PERIOD)).toBe(true);
    expect(isOrdered(DAY, AREA)).toBe(false);
  });

  it("gives round ends that hold every value of both charts", () => {
    expect(sharedAxis([3, 87], { zero: true, margin: 0 })).toEqual({
      min: 0,
      max: 100,
      interval: 20,
    });
    expect(sharedAxis([-0.3, 0.25], { zero: true, margin: 0 })).toEqual({
      min: -0.4,
      max: 0.4,
      interval: 0.2,
    });
    expect(sharedAxis([], { zero: true, margin: 0 })).toMatchObject({ min: 0, max: 1 });
    for (const values of [[5], [1e9, 1e9 + 3], [-7, -2], [0.00012, 0.0009]]) {
      const { min, max, interval } = sharedAxis(values, { zero: false, margin: 0.05 });
      expect(min).toBeLessThan(Math.min(...values));
      expect(max).toBeGreaterThan(Math.max(...values));
      expect((max - min) / interval).toBeLessThanOrEqual(12);
    }
  });
});

describe("an overlay", () => {
  it("draws both lines over every date, with gaps, its own color, dash, and marker", () => {
    const { option, label, beside, exploration } = draw("line", layer());
    expect(beside).toBeUndefined();
    expect(label).toBe("Line chart of Visits, Plan by Day, comparing Actuals with Budget");
    expect(axes(option).x).toEqual(["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"]);
    const [own, other] = seriesOf(option);
    expect([own?.name, other?.name]).toEqual(["Visits · Actuals", "Plan · Budget"]);
    expect(own?.data).toEqual([10, 20, null, 40]);
    expect(other?.data).toEqual([null, 200, 300, 400]);
    expect(own?.itemStyle.color).not.toBe(other?.itemStyle.color);
    expect(own?.lineStyle?.type).not.toBe(other?.lineStyle?.type);
    expect(own?.symbol).not.toBe(other?.symbol);
    expect(exploration.describe(1, 2)).toEqual({
      title: "Day: 2026-01-03",
      values: [{ name: "Plan · Budget", value: 300, unit: undefined }],
    });
    expect(exploration.describe(0, 2)).toBeNull();
    // The chart's own rows keep their IDs, so a zoomed view stays where it was.
    expect(exploration.zoomAxes[0]).toMatchObject({
      categories: [{ id: "a0" }, { id: "a1" }, { id: "b1" }, { id: "a2" }],
    });
  });

  it("stripes the comparison's bars, and stacks each dataset on its own", () => {
    const { option } = draw("bar", layer(), { ...CONFIG, bar: { stacked: true } });
    const [own, other] = seriesOf(option);
    expect(own?.itemStyle.decal).toBeUndefined();
    expect(other?.itemStyle.decal).toBeDefined();
    expect(own?.stack).not.toBe(other?.stack);
  });

  it("keeps the chart's series apart from the comparison, and aggregates both", () => {
    const more = rowsOf(["day", "visits", "region"], [["2026-01-01", 5, "South"]], "c");
    const config = { encoding: { ...CONFIG.encoding, series: "region", aggregate: "sum" } };
    const { option } = draw("line", layer(), config, [...OWN, ...more]);
    expect(seriesOf(option).map(({ name, data }) => [name, data])).toEqual([
      ["North · Actuals", [10, null, null, 40]],
      ["South · Actuals", [5, 20, null, null]],
      ["Plan · Budget", [null, 200, 300, 400]],
    ]);
    expect(new Set(seriesOf(option).map(({ itemStyle }) => itemStyle.color)).size).toBe(3);
  });

  it("uses the match field as the x axis, whatever the chart's x field is", () => {
    const { option } = draw("bar", layer({ join: REGION, otherJoin: AREA }));
    expect(axes(option).x).toEqual(["North", "South", "East", "North"]);
    expect((option.xAxis as { name: string }).name).toBe("Region");
  });

  it("plots both as points of a scatter plot, each on its own match field", () => {
    const { option } = draw("scatter", layer({ join: VISITS, otherJoin: PLAN }), {
      encoding: { x: "visits", y: ["visits"] },
    });
    const [own, other] = seriesOf(option);
    expect(own?.data).toHaveLength(3);
    expect(other?.data[0]).toEqual([200, 200]);
    expect(own?.symbol).not.toBe(other?.symbol);
  });
});

describe("side by side", () => {
  const apart = layer({ layout: "side-by-side" });

  it("gives both charts the same dates and the same scale", () => {
    for (const type of ["bar", "line"] as const) {
      const { option, label, beside } = draw(type, apart);
      if (beside === undefined) throw new Error("one chart");
      expect(axes(beside.option).x).toEqual(axes(option).x);
      expect(axes(option).y).toMatchObject({ min: 0, max: 400, interval: 100 });
      expect(axes(beside.option).y).toMatchObject({ min: 0, max: 400, interval: 100 });
      expect(seriesOf(option).map(({ name }) => name)).toEqual(["Visits · Actuals"]);
      expect(seriesOf(beside.option).map(({ name }) => name)).toEqual(["Plan · Budget"]);
      expect(label).toMatch(/of Visits by Day, Actuals$/);
      expect(beside.label).toMatch(/of Plan by Day, Budget$/);
      expect(beside.exploration.zoomAxes).toEqual(draw(type, layer()).exploration.zoomAxes);
      expect(beside.exploration.describe(0, 1)?.values[0]?.value).toBe(200);
    }
  });

  it("makes room for whole stacks", () => {
    const config = { encoding: { x: "day", y: ["visits", "visits2"] }, bar: { stacked: true } };
    const rows = OWN.map((row) => ({ ...row, data: { ...row.data, visits2: 900 } }));
    const second = { ...VISITS, id: "visits2", name: "More" };
    const { option, beside } = draw("bar", apart, config, rows, [DAY, VISITS, second]);
    // 40 + 900 in one bar.
    expect(axes(option).y.max).toBe(1000);
    expect(beside === undefined ? null : axes(beside.option).y.max).toBe(1000);
  });

  it("shares both axes of two scatter plots", () => {
    const { option, beside } = draw(
      "scatter",
      layer({ join: VISITS, otherJoin: PLAN, layout: "side-by-side" }),
      { encoding: { x: "visits", y: ["visits"] } },
    );
    const ends = (drawn: ChartOption | undefined) =>
      [drawn?.xAxis, drawn?.yAxis].map((axis) => {
        const { min, max } = axis as { min: number; max: number };
        return [min, max];
      });
    expect(ends(beside?.option)).toEqual(ends(option));
    expect(ends(option)[0]?.[0]).toBeLessThan(10);
    expect(ends(option)[0]?.[1]).toBeGreaterThan(400);
  });

  it("gives two heatmaps the same categories and one color scale", () => {
    const counted = draw("heatmap", layer({ layout: "side-by-side", category: AREA }), {
      encoding: { x: "day", y: ["region"], value: "visits", aggregate: "count" },
    });
    const { option, beside } = counted;
    if (beside === undefined) throw new Error("one heatmap");
    expect(axes(option).x).toEqual(axes(beside.option).x);
    expect((option.yAxis as { data: unknown }).data).toEqual(["North", "South", "East"]);
    expect((beside.option.yAxis as { data: unknown }).data).toEqual(
      (option.yAxis as { data: unknown }).data,
    );
    const scale = (drawn: ChartOption) => (drawn as { visualMap: object }).visualMap;
    expect(scale(option)).toEqual(scale(beside.option));
    // No cell where a dataset has no row, also when counting rows.
    expect(seriesOf(option)[0]?.data).toHaveLength(3);
    expect(seriesOf(beside.option)[0]?.data).toHaveLength(3);
    // Counts are one measure, whatever the fields counted.
    expect(counted.colorScales).toEqual({ shared: true, measures: ["count", "count"] });
  });

  const heatmapConfig = {
    encoding: { x: "day", y: ["region"], value: "visits", aggregate: "sum" },
  };
  const visualMap = (drawn: ChartOption) =>
    (drawn as { visualMap: { min: number; max: number; text: string[] } }).visualMap;

  it("gives heatmaps of different measures or units each its own labeled color scale", () => {
    // Visits in people against a plan without a unit.
    const drawn = draw("heatmap", layer({ layout: "side-by-side", category: AREA }), heatmapConfig);
    if (drawn.beside === undefined) throw new Error("one heatmap");
    expect(drawn.colorScales).toEqual({ shared: false, measures: ["Visits (people)", "Plan"] });
    expect(visualMap(drawn.option)).toMatchObject({
      min: 10,
      max: 40,
      text: ["40", "Visits (people): 10"],
    });
    expect(visualMap(drawn.beside.option)).toMatchObject({
      min: 200,
      max: 400,
      text: ["400", "Plan: 200"],
    });
    expect(drawn.label).toMatch(/its own color scale for Visits \(people\)/);
    expect(drawn.beside.label).toMatch(/its own color scale for Plan, Budget$/);

    // The same name in other units is still another measure.
    const inEuros = { ...VISITS, id: "plan", unit: "€" };
    const euros = draw(
      "heatmap",
      layer({ layout: "side-by-side", category: AREA, y: [inEuros] }),
      heatmapConfig,
    );
    expect(euros.colorScales?.shared).toBe(false);
  });

  it("gives heatmaps of the same measure in the same units one color scale", () => {
    const visits = { ...VISITS, id: "plan", name: " visits " };
    const drawn = draw(
      "heatmap",
      layer({ layout: "side-by-side", category: AREA, y: [visits] }),
      heatmapConfig,
    );
    if (drawn.beside === undefined) throw new Error("one heatmap");
    expect(drawn.colorScales).toEqual({
      shared: true,
      measures: ["Visits (people)", "visits (people)"],
    });
    expect(visualMap(drawn.option)).toEqual(visualMap(drawn.beside.option));
    expect(visualMap(drawn.option)).toMatchObject({ min: 10, max: 400 });
    expect(drawn.label).toMatch(/one color scale for both/);
  });
});
