import type { CellValue, DatasetColumn } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { renderChart } from "./chart";
import type { ChartData, ChartTheme, ComparisonLayer } from "./common";

// "View as table" (EXP-06): every renderer gives what it plots as tables, the chart's own values
// first and a comparison's in a table of its own.

const THEME: ChartTheme = {
  palette: ["#4F46C8", "#087F8C", "#B45309", "#B72D68", "#2563A6"],
  text: "#555D74",
  gridline: "#DFE3ED",
  surface: "#FFFFFF",
  font: "Inter",
};

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const DAY: DatasetColumn = { id: id(1), name: "Day", type: "date" };
const TEMP: DatasetColumn = { id: id(2), name: "Temp", type: "number", unit: "°C" };
const CITY: DatasetColumn = { id: id(3), name: "City", type: "string" };
const RAIN: DatasetColumn = { id: id(4), name: "Rain", type: "number", unit: "mm" };

function data(rows: CellValue[][], comparison?: ComparisonLayer): ChartData {
  return {
    columns: [DAY, TEMP, CITY, RAIN],
    rows: rows.map((cells, index) => ({
      id: `row-${index}`,
      data: Object.fromEntries(
        [DAY, TEMP, CITY, RAIN].map((column, at) => [column.id, cells[at] ?? null]),
      ),
    })),
    comparison,
  };
}

const ROWS: CellValue[][] = [
  ["2026-01-01", 4, "Oslo", 1],
  ["2026-01-01", 10, "Rome", 0],
  ["2026-01-02", 6, "Oslo", 3],
  ["2026-01-02", 12, "Rome", null],
];

function tablesOf(type: Parameters<typeof renderChart>[0], config: object, chartData: ChartData) {
  const result = renderChart(type, config, chartData, THEME, { animation: false });
  if (result.kind !== "chart") throw new Error(JSON.stringify(result));
  return [...result.tables, ...(result.beside?.tables ?? [])];
}

describe("the values a chart plots, as tables", () => {
  it("gives a bar chart one row per category, a column per series, values after aggregation", () => {
    const [table, ...rest] = tablesOf(
      "bar",
      { encoding: { x: DAY.id, y: [TEMP.id, RAIN.id], aggregate: "sum" } },
      data(ROWS),
    );
    expect(rest).toEqual([]);
    expect(table).toEqual({
      caption: "Temp, Rain by Day",
      columns: [
        { name: "Day", numeric: false },
        { name: "Temp", numeric: true },
        { name: "Rain", numeric: true },
      ],
      rows: [
        ["2026-01-01", { value: 14, unit: "°C" }, { value: 1, unit: "mm" }],
        ["2026-01-02", { value: 18, unit: "°C" }, { value: 3, unit: "mm" }],
      ],
    });
  });

  it("splits a line chart by series and keeps an empty value empty", () => {
    const [table] = tablesOf(
      "line",
      { encoding: { x: DAY.id, y: [RAIN.id], series: CITY.id } },
      data(ROWS),
    );
    expect(table?.columns.map(({ name }) => name)).toEqual(["Day", "Oslo", "Rome"]);
    // Without aggregation every row is a category of its own.
    expect(table?.rows).toEqual([
      ["2026-01-01", { value: 1, unit: "mm" }, null],
      ["2026-01-01", null, { value: 0, unit: "mm" }],
      ["2026-01-02", { value: 3, unit: "mm" }, null],
    ]);
  });

  it("gives a count without the unit of the field counted", () => {
    const [table] = tablesOf(
      "bar",
      { encoding: { x: DAY.id, y: [TEMP.id], aggregate: "count" } },
      data(ROWS),
    );
    expect(table?.rows[0]).toEqual(["2026-01-01", { value: 2, unit: undefined }]);
  });

  it("gives a scatter plot one row per point, naming the series when there are several", () => {
    const [one] = tablesOf("scatter", { encoding: { x: TEMP.id, y: [RAIN.id] } }, data(ROWS));
    expect(one?.columns).toEqual([
      { name: "Temp", numeric: true },
      { name: "Rain", numeric: true },
    ]);
    expect(one?.rows).toHaveLength(3);
    const [split] = tablesOf(
      "scatter",
      { encoding: { x: TEMP.id, y: [RAIN.id], series: CITY.id } },
      data(ROWS),
    );
    expect(split?.rows).toEqual([
      ["Oslo", { value: 4, unit: "°C" }, { value: 1, unit: "mm" }],
      ["Oslo", { value: 6, unit: "°C" }, { value: 3, unit: "mm" }],
      ["Rome", { value: 10, unit: "°C" }, { value: 0, unit: "mm" }],
    ]);
  });

  it("gives a heatmap one row per cell drawn", () => {
    const [table] = tablesOf(
      "heatmap",
      { encoding: { x: DAY.id, y: [CITY.id], value: TEMP.id, aggregate: "avg" } },
      data(ROWS),
    );
    expect(table).toMatchObject({
      caption: "Temp by Day and City",
      columns: [
        { name: "Day", numeric: false },
        { name: "City", numeric: false },
        { name: "Temp", numeric: true },
      ],
    });
    expect(table?.rows).toContainEqual(["2026-01-02", "Rome", { value: 12, unit: "°C" }]);
    expect(table?.rows).toHaveLength(4);
  });

  it("puts a comparison's values in a table of their own, overlaid or side by side", () => {
    const other: ComparisonLayer = {
      names: ["Weather", "Forecast"],
      layout: "overlay",
      join: DAY,
      otherJoin: { id: "f-day", name: "Day", type: "date" },
      y: [{ id: "f-temp", name: "Forecast temp", type: "number", unit: "°C" }],
      rows: [
        { id: "f0", data: { "f-day": "2026-01-02", "f-temp": 7 } },
        { id: "f1", data: { "f-day": "2026-01-03", "f-temp": 8 } },
      ],
    };
    const config = { encoding: { x: DAY.id, y: [TEMP.id], aggregate: "max" } };
    for (const layout of ["overlay", "side-by-side"] as const) {
      const tables = tablesOf("line", config, data(ROWS, { ...other, layout }));
      expect(tables.map(({ caption }) => caption)).toEqual([
        "Temp by Day, Weather",
        "Forecast temp by Day, Forecast",
      ]);
      // Each lists only the days its own dataset has.
      expect(tables[0]?.rows.map((row) => row[0])).toEqual(["2026-01-01", "2026-01-02"]);
      expect(tables[1]?.rows).toEqual([
        ["2026-01-02", { value: 7, unit: "°C" }],
        ["2026-01-03", { value: 8, unit: "°C" }],
      ]);
    }
  });
});
