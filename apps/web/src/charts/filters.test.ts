import { MAX_SHARED_FILTERS, type CellValue, type FilterCondition } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { renderChart } from "../render/chart";
import type { ChartData, ChartTheme } from "../render/common";
import {
  MAX_CHOICES,
  applyForEveryone,
  choiceCondition,
  filterChoices,
  filterProblem,
  filterRows,
  rangeCondition,
  rangeStops,
  rangeThumbs,
  sharedFilters,
  withFilter,
} from "./filters";

// "My view" and shared filters apart from the page (EXP-03).

const [MONTH, VISITS, REGION, GONE] = [1, 2, 3, 4].map(
  (index) => `00000000-0000-4000-8000-00000000000${index}`,
) as [string, string, string, string];
const visits = { id: VISITS, name: "Visits", type: "number" };

const DATA: ChartData = {
  columns: [
    { id: MONTH, name: "Month", type: "date" },
    visits,
    { id: REGION, name: "Region", type: "string" },
  ],
  rows: (
    [
      ["2026-03-01", 170, "North"],
      ["2026-01-01", 120, "South"],
      ["2026-02-01", 145, "North"],
      ["2026-04-01", null, null],
      ["2026-05-01", 120, "East"],
    ] as [string, number | null, string | null][]
  ).map(([month, count, region], index) => ({
    id: `row-${index}`,
    data: { [MONTH]: month, [VISITS]: count, [REGION]: region } as Record<string, CellValue>,
  })),
};
const shown = (...filters: FilterCondition[]) => filterRows(DATA, filters).map(({ id }) => id);
const atLeast = (value: number): FilterCondition => ({ columnId: VISITS, op: "gte", value });
const between = (a: number, b: number): FilterCondition => ({
  columnId: VISITS,
  op: "between",
  value: [a, b],
});

describe("filtering the chart's rows", () => {
  it("keeps the rows that pass every filter, in order", () => {
    expect(shown()).toEqual(["row-0", "row-1", "row-2", "row-3", "row-4"]);
    expect(shown(atLeast(130), choiceCondition(REGION, "North"))).toEqual(["row-0", "row-2"]);
    expect(shown(choiceCondition(REGION, null))).toEqual(["row-3"]);
    expect(shown(atLeast(500))).toEqual([]);
  });

  it("does not apply a filter whose column is gone or holds something else, and says so", () => {
    const gone = choiceCondition(GONE, "x");
    const text: FilterCondition = { columnId: REGION, op: "gte", value: 5 };
    expect(shown(gone, text, atLeast(150))).toEqual(["row-0"]);
    expect(filterProblem(DATA.columns, gone)).toMatch(/column is no longer in the data/);
    expect(filterProblem(DATA.columns, text)).toMatch(/Not applied: .*Region/);
    expect(filterProblem(DATA.columns, atLeast(1))).toBeNull();
  });

  it("reads the shared filters of a config, which may have none", () => {
    expect(sharedFilters({})).toEqual([]);
    expect(sharedFilters({ filters: { shared: [atLeast(1)] } })).toEqual([atLeast(1)]);
  });

  it("keeps a series' color while a filter hides the others", () => {
    const theme: ChartTheme = {
      palette: ["#111111", "#222222", "#333333"],
      text: "#000000",
      gridline: "#000000",
      surface: "#FFFFFF",
      font: "Inter",
    };
    const config = { encoding: { x: MONTH, y: [VISITS], series: REGION } };
    const colors = (rows: ChartData["rows"], type: "line" | "scatter") => {
      const result = renderChart(
        type,
        type === "line" ? config : { encoding: { ...config.encoding, x: VISITS } },
        { ...DATA, rows, allRows: DATA.rows },
        theme,
        { animation: false },
      );
      if (result.kind !== "chart" || !Array.isArray(result.option.series)) throw new Error();
      return Object.fromEntries(
        result.option.series.map(({ name, itemStyle }) => [
          name,
          (itemStyle as { color: string }).color,
        ]),
      );
    };
    for (const type of ["line", "scatter"] as const) {
      const all = colors(DATA.rows, type);
      expect(all).toMatchObject({ North: "#111111", South: "#222222" });
      const south = filterRows(DATA, [choiceCondition(REGION, "South")]);
      expect(colors(south, type)).toEqual({ South: "#222222" });
    }
  });
});

describe("the range slider", () => {
  const stops = rangeStops(DATA.rows, visits);

  it("stops at each value once, in order, for numbers and dates", () => {
    expect(stops).toEqual([120, 145, 170]);
    expect(rangeStops(DATA.rows, { id: MONTH, name: "Month", type: "date" })[0]).toBe("2026-01-01");
  });

  it("filters by the ends that were moved, and leaves the others open", () => {
    expect(rangeCondition(VISITS, stops, [0, 2])).toBeNull();
    expect(rangeCondition(VISITS, stops, [1, 2])).toEqual(atLeast(145));
    expect(rangeCondition(VISITS, stops, [0, 1])).toEqual({
      columnId: VISITS,
      op: "lte",
      value: 145,
    });
    expect(rangeCondition(VISITS, stops, [1, 1])).toEqual(between(145, 145));
    expect(rangeCondition(VISITS, [], [0, 0])).toBeNull();
  });

  it("puts the thumbs where the filter is, also after the values changed", () => {
    expect(rangeThumbs(stops, undefined)).toEqual([0, 2]);
    expect(rangeThumbs(stops, atLeast(145))).toEqual([1, 2]);
    // 130 is no value: the first one the filter lets through.
    expect(rangeThumbs(stops, between(130, 150))).toEqual([1, 1]);
    expect(rangeThumbs([100, 145, 170, 500], atLeast(145))).toEqual([1, 3]);
    expect(rangeThumbs(stops, atLeast(999))).toEqual([2, 2]);
    expect(rangeThumbs([], atLeast(1))).toEqual([0, 0]);
  });
});

describe("the filter drop-down", () => {
  it("lists each value once in order, then empty cells, and says how many it left out", () => {
    expect(filterChoices(DATA.rows, REGION)).toEqual({
      values: ["East", "North", "South", null],
      more: 0,
    });
    const many = Array.from({ length: MAX_CHOICES + 5 }, (_, index) => ({
      id: String(index),
      data: { [REGION]: `r${index}` },
    }));
    const { values, more } = filterChoices(many, REGION);
    expect([values.length, more]).toEqual([MAX_CHOICES, 5]);
  });

  it("keeps one filter for each column, in place", () => {
    const north = choiceCondition(REGION, "North");
    const both = withFilter([atLeast(1)], REGION, north);
    expect(both).toEqual([atLeast(1), north]);
    expect(withFilter(both, VISITS, atLeast(2))).toEqual([atLeast(2), north]);
    expect(withFilter(both, VISITS, null)).toEqual([north]);
    expect(withFilter(both, MONTH, null)).toEqual(both);
  });
});

describe("apply for everyone", () => {
  it("shows everyone what the editor sees, without filters that became redundant", () => {
    const north = choiceCondition(REGION, "North");
    const cases: [shared: FilterCondition[], mine: FilterCondition[], next: FilterCondition[]][] = [
      [[], [atLeast(130)], [atLeast(130)]],
      // Narrower on the same column: the wider one goes.
      [[atLeast(120), north], [between(130, 150)], [north, between(130, 150)]],
      // Changed by someone else meanwhile, so neither holds the other: both stay.
      [[between(100, 145)], [atLeast(130)], [between(100, 145), atLeast(130)]],
      // Already there, with the key order the database gives back.
      [[{ op: "eq", value: "North", columnId: REGION }], [north], [north]],
    ];
    for (const [shared, mine, next] of cases) {
      const applied = applyForEveryone(shared, mine);
      expect(applied).toEqual(next);
      expect(shown(...(applied ?? []))).toEqual(shown(...shared, ...mine));
    }
  });

  it("refuses more filters than a chart can hold", () => {
    const full = Array.from({ length: MAX_SHARED_FILTERS }, (_, index) =>
      choiceCondition(REGION, `r${index}`),
    );
    expect(applyForEveryone(full, [atLeast(1)])).toBeNull();
    expect(applyForEveryone([...full.slice(1), atLeast(0)], [atLeast(1)])).toHaveLength(
      MAX_SHARED_FILTERS,
    );
  });
});
