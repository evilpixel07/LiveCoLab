import { type CellValue, type FilterCondition } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { renderChart } from "../render/chart";
import type { ChartData, ChartTheme } from "../render/common";
import {
  MAX_CHOICES,
  applyForEveryone,
  choiceCondition,
  columnValues,
  filterProblem,
  filterRows,
  filtersText,
  rangeCondition,
  rangeStops,
  rangeThumbs,
  searchChoices,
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
  it("offers each value once in order, then empty cells", () => {
    expect(columnValues(DATA.rows, REGION)).toEqual(["East", "North", "South", null]);
  });

  const many = Array.from({ length: 1500 }, (_, index) => `city ${String(index).padStart(4, "0")}`);

  it("shows 200 at once, and finds any of the others", () => {
    const first = searchChoices(many, "", undefined);
    expect([first.shown.length, first.total]).toEqual([MAX_CHOICES, 1500]);
    expect(first.shown).not.toContain("city 1234");
    expect(searchChoices(many, " CITY 1234 ", undefined)).toEqual({
      shown: ["city 1234"],
      total: 1,
    });
    // A value that equals the search is shown even when over 200 earlier ones contain it.
    const short = [...many.map((city) => `${city} z`), "z", "zoo"];
    const { shown, total } = searchChoices(short, "Z", undefined);
    expect(shown.slice(0, 3)).toEqual(["z", "zoo", "city 0000 z"]);
    expect([shown.length, total]).toEqual([MAX_CHOICES, 1502]);
    for (const city of many) expect(searchChoices(many, city, undefined).shown[0]).toBe(city);
  });

  it("finds empty cells and true or false by their text, and nothing for no match", () => {
    expect(searchChoices(["a", null], "blank", undefined).shown).toEqual([null]);
    expect(searchChoices([false, true], "tr", undefined).shown).toEqual([true]);
    expect(searchChoices(many, "nowhere", undefined)).toEqual({ shown: [], total: 0 });
  });

  it("keeps the selected value on top, within the 200 and whatever the search", () => {
    const { shown } = searchChoices(many, "", "city 1234");
    expect(shown).toHaveLength(MAX_CHOICES);
    expect(shown.slice(0, 2)).toEqual(["city 1234", "city 0000"]);
    expect(searchChoices(many, "0007", "city 1234").shown).toEqual(["city 1234", "city 0007"]);
    // Also when a live update removed its last row.
    expect(searchChoices(["a"], "", "gone").shown).toEqual(["gone", "a"]);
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
  const apply = (shared: FilterCondition[], mine: FilterCondition[]) =>
    applyForEveryone(DATA.columns, shared, mine);
  const north = choiceCondition(REGION, "North");
  const visitsIs = (op: "gt" | "lt" | "lte" | "eq" | "neq", value: number): FilterCondition => ({
    columnId: VISITS,
    op,
    value,
  });

  it("shows everyone what the editor sees, without the filters that became redundant", () => {
    const regions: FilterCondition = { columnId: REGION, op: "in", value: ["North", "South"] };
    const contains = (value: string): FilterCondition => ({
      columnId: REGION,
      op: "contains",
      value,
    });
    const cases: [shared: FilterCondition[], mine: FilterCondition[], next: FilterCondition[]][] = [
      [[], [atLeast(130)], [atLeast(130)]],
      // Narrower on the same column: the wider one goes, also when it is the new one.
      [[atLeast(120), north], [between(130, 150)], [north, between(130, 150)]],
      [[between(130, 150)], [atLeast(120)], [between(130, 150)]],
      [[visitsIs("gt", 120)], [atLeast(120)], [visitsIs("gt", 120)]],
      [[atLeast(120)], [visitsIs("gt", 120)], [visitsIs("gt", 120)]],
      [[visitsIs("gt", 100), visitsIs("neq", 5)], [between(145, 145)], [between(145, 145)]],
      // One value says more than a list, a text, or an exclusion it fits.
      [[regions, contains("or"), choiceCondition(REGION, "North")], [], [north]],
      [[contains("o")], [contains("ORT")], [contains("ORT")]],
      // Neither holds the other: both stay.
      [[between(100, 145)], [atLeast(130)], [between(100, 145), atLeast(130)]],
      [[visitsIs("neq", 120)], [atLeast(100)], [visitsIs("neq", 120), atLeast(100)]],
      [[regions], [contains("Nor")], [regions, contains("Nor")]],
      // Both listed values contain it, so it adds nothing.
      [[contains("th")], [regions], [regions]],
      // Already there, with the key order the database gives back.
      [[{ op: "eq", value: "North", columnId: REGION }], [north], [north]],
    ];
    for (const [shared, mine, next] of cases) {
      const applied = apply(shared, mine);
      expect(applied).toEqual(next);
      expect(shown(...applied)).toEqual(shown(...shared, ...mine));
    }
  });

  it("never drops a filter because of one that does not apply, and does not add one", () => {
    const text: FilterCondition = { columnId: VISITS, op: "eq", value: "150" };
    const gone = choiceCondition(GONE, "x");
    expect(apply([visitsIs("neq", 5), gone], [text, gone])).toEqual([visitsIs("neq", 5), gone]);
    expect(apply([text], [atLeast(1)])).toEqual([text, atLeast(1)]);
  });
});

describe("the filters in the chart's description", () => {
  const columns = [visits, { id: REGION, name: "Region", type: "string" }];
  it("names the filters for everyone and this viewer's own, and nothing without any", () => {
    const shared: FilterCondition[] = [{ columnId: REGION, op: "eq", value: "North" }];
    const mine: FilterCondition[] = [{ columnId: VISITS, op: "gte", value: 100 }];
    expect(filtersText([], [], columns)).toBe("");
    const text = filtersText(shared, mine, columns);
    expect(text).toMatch(
      /^Filtered for everyone: .*Region.*North.*\. Filtered in my view: .*Visits.*100.*\.$/,
    );
    expect(filtersText([], mine, columns)).toMatch(/^Filtered in my view: /);
  });
});
