import type { CellValue } from "@livecolab/shared";
import type { BarSeriesOption, LineSeriesOption } from "echarts/charts";
import { describe, expect, it } from "vitest";
import { renderBarLine, type BarLineOption } from "./barLine";
import { BLANK_LABEL, type ChartData, type ChartTheme } from "./common";

const THEME: ChartTheme = {
  palette: ["#4F46C8", "#087F8C", "#B45309", "#B72D68", "#2563A6"],
  text: "#555D74",
  gridline: "#DFE3ED",
  surface: "#FFFFFF",
  font: "Inter",
};

// Fixed column IDs so the option snapshots are stable.
const MONTH = "00000000-0000-4000-8000-000000000001";
const VISITS = "00000000-0000-4000-8000-000000000002";
const SIGNUPS = "00000000-0000-4000-8000-000000000003";
const REGION = "00000000-0000-4000-8000-000000000004";
const NOTE = "00000000-0000-4000-8000-000000000005";

/** Sample data (TEST_PLAN.md section 2) plus a second measure, a region, and a text column. */
function fixture(rows: [string | null, number | null, number | null, string | null][]): ChartData {
  return {
    columns: [
      { id: MONTH, name: "Month", type: "string" },
      { id: VISITS, name: "Visits", type: "number" },
      { id: SIGNUPS, name: "Sign-ups", type: "number" },
      { id: REGION, name: "Region", type: "string" },
      { id: NOTE, name: "Note", type: "string" },
    ],
    rows: rows.map(([month, visits, signups, region], index) => ({
      id: `row-${index}`,
      data: { [MONTH]: month, [VISITS]: visits, [SIGNUPS]: signups, [REGION]: region } as Record<
        string,
        CellValue
      >,
    })),
  };
}

const SAMPLE = fixture([
  ["January", 120, 12, "North"],
  ["February", 145, 18, "North"],
  ["March", 170, 21, "North"],
  ["April", 155, 17, "North"],
]);

const REGIONS = fixture([
  ["January", 120, 12, "North"],
  ["January", 80, 9, "South"],
  ["February", 145, 18, "North"],
  ["February", 95, 11, "South"],
  ["March", 170, 21, "North"],
  ["March", null, 14, "South"],
]);

function chart(result: ReturnType<typeof renderBarLine>): { option: BarLineOption; label: string } {
  if (result.kind !== "chart") throw new Error(`expected a chart, got ${JSON.stringify(result)}`);
  return result;
}

function seriesOf(option: BarLineOption) {
  return option.series as (BarSeriesOption | LineSeriesOption)[];
}

describe("bar charts", () => {
  it("draws one series of Visits by Month from the Sample data", () => {
    const result = chart(
      renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS] } }, SAMPLE, THEME),
    );
    expect(result.label).toBe("Bar chart of Visits by Month");
    expect(result.option).toMatchSnapshot();
  });

  it("groups two value columns side by side in palette order", () => {
    const { option } = chart(
      renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS, SIGNUPS] } }, SAMPLE, THEME),
    );
    expect(option).toMatchSnapshot();
    const series = seriesOf(option);
    expect(series.map((s) => s.name)).toEqual(["Visits", "Sign-ups"]);
    expect(series.map((s) => s.itemStyle?.color)).toEqual(["#4F46C8", "#087F8C"]);
    expect(series.every((s) => (s as BarSeriesOption).stack === undefined)).toBe(true);
  });

  it("stacks series split by a column, summing rows that share a month", () => {
    const config = {
      encoding: { x: MONTH, y: [VISITS], series: REGION, aggregate: "sum" },
      bar: { stacked: true },
    };
    const result = chart(renderBarLine("bar", config, REGIONS, THEME));
    expect(result.label).toBe("Stacked bar chart of Visits by Month");
    expect(result.option).toMatchSnapshot();
    expect(result.option.xAxis).toMatchObject({ data: ["January", "February", "March"] });
    expect(seriesOf(result.option)).toMatchObject([
      { name: "North", stack: "total", data: [120, 145, 170] },
      { name: "South", stack: "total", data: [80, 95, null] },
    ]);
  });

  it("names split series by value column and split value when there are several of each", () => {
    const config = {
      encoding: { x: MONTH, y: [VISITS, SIGNUPS], series: REGION, aggregate: "max" },
    };
    const { option } = chart(renderBarLine("bar", config, REGIONS, THEME));
    expect(seriesOf(option).map((s) => s.name)).toEqual([
      "Visits · North",
      "Visits · South",
      "Sign-ups · North",
      "Sign-ups · South",
    ]);
  });

  it("stripes the bars of series past the five palette colors", () => {
    const config = { encoding: { x: REGION, y: [VISITS], series: MONTH } };
    const data = fixture(
      ["A", "B", "C", "D", "E", "F"].map(
        (month) => [month, 1, 1, "North"] as [string, number, number, string],
      ),
    );
    const series = seriesOf(chart(renderBarLine("bar", config, data, THEME)).option);
    expect(series).toHaveLength(6);
    expect(series[5]?.itemStyle).toMatchObject({ color: "#4F46C8", decal: { symbol: "rect" } });
    expect(series.slice(0, 5).every((s) => s.itemStyle?.decal === undefined)).toBe(true);
  });
});

describe("line charts", () => {
  it("gives each series its own color, line style, and marker shape", () => {
    const config = { encoding: { x: MONTH, y: [VISITS], series: REGION, aggregate: "sum" } };
    const result = chart(renderBarLine("line", config, REGIONS, THEME));
    expect(result.label).toBe("Line chart of Visits by Month");
    expect(result.option).toMatchSnapshot();
    const series = seriesOf(result.option) as LineSeriesOption[];
    expect(series.map((s) => [s.itemStyle?.color, s.lineStyle?.type, s.symbol])).toEqual([
      ["#4F46C8", "solid", "circle"],
      ["#087F8C", "dashed", "rect"],
    ]);
    expect(result.option.xAxis).toMatchObject({ boundaryGap: false });
  });

  it("ignores bar stacking, which line charts do not have", () => {
    const config = { encoding: { x: MONTH, y: [VISITS] }, bar: { stacked: true } };
    // Not a valid line config, so the chart has no mappings at all.
    expect(renderBarLine("line", config, SAMPLE, THEME)).toEqual({
      kind: "empty",
      missing: ["x", "y"],
    });
  });
});

describe("settings", () => {
  it("starts the palette at the chosen color scheme", () => {
    const config = { encoding: { x: MONTH, y: [VISITS, SIGNUPS] }, colorScheme: "raspberry" };
    const series = seriesOf(chart(renderBarLine("bar", config, SAMPLE, THEME)).option);
    expect(series.map((s) => s.itemStyle?.color)).toEqual(["#B72D68", "#2563A6"]);
  });

  it("uses the axis labels when set and hides the legend when turned off", () => {
    const config = {
      encoding: { x: MONTH, y: [VISITS] },
      axes: { x: { label: "Month of 2026" }, y: { label: "" } },
      legend: { visible: false },
    };
    const { option, label } = chart(renderBarLine("bar", config, SAMPLE, THEME));
    expect(option.xAxis).toMatchObject({ name: "Month of 2026" });
    expect(option.yAxis).toMatchObject({ name: "Visits" });
    expect(option.legend).toMatchObject({ show: false });
    expect(option.grid).toMatchObject({ top: 24 });
    expect(label).toBe("Bar chart of Visits by Month of 2026");
  });

  it("keeps light gridlines and muted axis text from the theme", () => {
    const { option } = chart(
      renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS] } }, SAMPLE, THEME),
    );
    expect(option.yAxis).toMatchObject({
      splitLine: { lineStyle: { color: THEME.gridline } },
      axisLabel: { color: THEME.text },
    });
  });

  it("turns animation on only when asked", () => {
    const config = { encoding: { x: MONTH, y: [VISITS] } };
    expect(chart(renderBarLine("bar", config, SAMPLE, THEME)).option.animation).toBe(false);
    const animated = renderBarLine("bar", config, SAMPLE, THEME, { animation: true });
    expect(chart(animated).option.animation).toBe(true);
  });
});

describe("aggregation", () => {
  const data = fixture([
    ["January", 10, null, "North"],
    ["January", 30, null, "South"],
    ["February", 5, null, "North"],
    [null, 7, null, "North"],
    ["February", null, null, "South"],
  ]);
  const values = (aggregate: string) =>
    seriesOf(
      chart(renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS], aggregate } }, data, THEME))
        .option,
    )[0]?.data;

  it("draws every row in order without aggregation", () => {
    const { option } = chart(
      renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS] } }, data, THEME),
    );
    expect(option.xAxis).toMatchObject({
      data: ["January", "January", "February", BLANK_LABEL, "February"],
    });
    expect(values("none")).toEqual([10, 30, 5, 7, null]);
  });

  it("combines rows that share an x value", () => {
    expect(values("sum")).toEqual([40, 5, 7]);
    expect(values("avg")).toEqual([20, 5, 7]);
    expect(values("min")).toEqual([10, 5, 7]);
    expect(values("max")).toEqual([30, 5, 7]);
    expect(values("count")).toEqual([2, 1, 1]);
  });
});

describe("empty state", () => {
  it("asks for x and y when nothing is mapped", () => {
    expect(renderBarLine("bar", {}, SAMPLE, THEME)).toEqual({ kind: "empty", missing: ["x", "y"] });
    expect(renderBarLine("line", { encoding: { x: null, y: [] } }, SAMPLE, THEME)).toEqual({
      kind: "empty",
      missing: ["x", "y"],
    });
  });

  it("asks for y when a value column is text or no longer exists", () => {
    const text = { encoding: { x: MONTH, y: [VISITS, NOTE] } };
    expect(renderBarLine("bar", text, SAMPLE, THEME)).toEqual({ kind: "empty", missing: ["y"] });
    const gone = { encoding: { x: MONTH, y: ["00000000-0000-4000-8000-0000000000ff"] } };
    expect(renderBarLine("line", gone, SAMPLE, THEME)).toEqual({ kind: "empty", missing: ["y"] });
  });

  it("asks for x and the series field when their columns no longer exist", () => {
    const gone = "00000000-0000-4000-8000-0000000000ee";
    const config = { encoding: { x: gone, y: [VISITS], series: gone } };
    expect(renderBarLine("bar", config, SAMPLE, THEME)).toEqual({
      kind: "empty",
      missing: ["x", "series"],
    });
  });

  it("treats a config that is not valid for the type as having no mappings", () => {
    const config = { encoding: { x: MONTH, y: [VISITS], value: SIGNUPS } };
    expect(renderBarLine("bar", config, SAMPLE, THEME)).toEqual({
      kind: "empty",
      missing: ["x", "y"],
    });
  });
});
