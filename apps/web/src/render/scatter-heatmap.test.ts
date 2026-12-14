import type { CellValue } from "@livecolab/shared";
import type { HeatmapSeriesOption, ScatterSeriesOption } from "echarts/charts";
import type { VisualMapComponentOption } from "echarts/components";
import { describe, expect, it } from "vitest";
import { renderChart } from "./chart";
import type { ChartData, ChartTheme } from "./common";
import {
  mix,
  renderHeatmap,
  renderScatter,
  type HeatmapOption,
  type ScatterOption,
} from "./scatterHeatmap";

const THEME: ChartTheme = {
  palette: ["#4f46c8", "#087f8c", "#b45309", "#b72d68", "#2563a6"],
  text: "#555d74",
  gridline: "#dfe3ed",
  surface: "#ffffff",
  font: "Inter",
};

// Fixed column IDs so the option snapshots are stable.
const MONTH = "00000000-0000-4000-8000-000000000001";
const VISITS = "00000000-0000-4000-8000-000000000002";
const SIGNUPS = "00000000-0000-4000-8000-000000000003";
const CHANNEL = "00000000-0000-4000-8000-000000000004";
const GONE = "00000000-0000-4000-8000-0000000000ff";

function fixture(rows: Record<string, CellValue>[]): ChartData {
  return {
    columns: [
      { id: MONTH, name: "Month", type: "string" },
      { id: VISITS, name: "Visits", type: "number" },
      { id: SIGNUPS, name: "Sign-ups", type: "number" },
      { id: CHANNEL, name: "Channel", type: "string" },
    ],
    rows: rows.map((data, index) => ({ id: `row-${index}`, data })),
  };
}

/** The scatter Sample data: Visits and Sign-ups per month. */
const SCATTER = fixture(
  (
    [
      ["January", 120, 12],
      ["February", 145, 18],
      ["March", 170, 21],
      ["April", 155, 17],
    ] as const
  ).map(([month, visits, signups]) => ({ [MONTH]: month, [VISITS]: visits, [SIGNUPS]: signups })),
);

/** The heatmap Sample data: each month's visits split 60/40 between Web and Mobile. */
const CHANNELS = fixture(
  (
    [
      ["January", "Web", 72],
      ["January", "Mobile", 48],
      ["February", "Web", 87],
      ["February", "Mobile", 58],
      ["March", "Web", 102],
      ["March", "Mobile", 68],
      ["April", "Web", 93],
      ["April", "Mobile", 62],
    ] as const
  ).map(([month, channel, visits]) => ({
    [MONTH]: month,
    [CHANNEL]: channel,
    [VISITS]: visits,
  })),
);

const HEATMAP_CONFIG = { encoding: { x: MONTH, y: [CHANNEL], value: VISITS } };

function scatter(config: unknown, data: ChartData = SCATTER) {
  const result = renderScatter(config, data, THEME);
  if (result.kind !== "chart") throw new Error(`expected a chart: ${JSON.stringify(result)}`);
  return { ...result, series: result.option.series as ScatterSeriesOption[] };
}

function heatmap(config: unknown, data: ChartData = CHANNELS) {
  const result = renderHeatmap(config, data, THEME);
  if (result.kind !== "chart") throw new Error(`expected a chart: ${JSON.stringify(result)}`);
  const option: HeatmapOption = result.option;
  return {
    ...result,
    visualMap: option.visualMap as VisualMapComponentOption & {
      min: number;
      max: number;
      text: string[];
      inRange: { color: string[] };
    },
    cells: (option.series as HeatmapSeriesOption[])[0]?.data,
  };
}

describe("scatter plots", () => {
  it("plots Sign-ups against Visits, one point per row", () => {
    const result = scatter({ encoding: { x: VISITS, y: [SIGNUPS] } });
    expect(result.label).toBe("Scatter plot of Sign-ups by Visits");
    expect(result.option).toMatchSnapshot();
    expect(result.series[0]?.data).toEqual([
      [120, 12],
      [145, 18],
      [170, 21],
      [155, 17],
    ]);
    const option: ScatterOption = result.option;
    expect(option.xAxis).toMatchObject({ type: "value", scale: true, name: "Visits" });
  });

  it("splits points into series with their own color and marker shape", () => {
    const data = fixture([
      { [VISITS]: 1, [SIGNUPS]: 2, [CHANNEL]: "Web" },
      { [VISITS]: 3, [SIGNUPS]: 4, [CHANNEL]: "Mobile" },
      { [VISITS]: 5, [SIGNUPS]: 6, [CHANNEL]: "Web" },
    ]);
    const result = scatter({ encoding: { x: VISITS, y: [SIGNUPS], series: CHANNEL } }, data);
    expect(result.series.map((s) => [s.name, s.data, s.symbol, s.itemStyle?.color])).toEqual([
      [
        "Web",
        [
          [1, 2],
          [5, 6],
        ],
        "circle",
        "#4f46c8",
      ],
      ["Mobile", [[3, 4]], "rect", "#087f8c"],
    ]);
  });

  it("skips rows without a number in x or y", () => {
    const data = fixture([
      { [VISITS]: 1, [SIGNUPS]: null },
      { [VISITS]: null, [SIGNUPS]: 2 },
      { [VISITS]: 3, [SIGNUPS]: 4 },
    ]);
    expect(scatter({ encoding: { x: VISITS, y: [SIGNUPS] } }, data).series[0]?.data).toEqual([
      [3, 4],
    ]);
  });

  it("uses the color scheme, axis labels, and legend setting", () => {
    const result = scatter({
      encoding: { x: VISITS, y: [SIGNUPS] },
      colorScheme: "orange",
      axes: { x: { label: "Monthly visits" }, y: { label: "New accounts" } },
      legend: { visible: false },
    });
    expect(result.series[0]?.itemStyle?.color).toBe("#b45309");
    expect(result.option.legend).toMatchObject({ show: false });
    expect(result.label).toBe("Scatter plot of New accounts by Monthly visits");
  });

  it("asks for a numeric x field, numeric y fields, and a series field that exists", () => {
    expect(renderScatter({}, SCATTER, THEME)).toEqual({
      kind: "empty",
      missing: ["numericX", "y"],
    });
    // The bar chart Sample data maps text months to x, which a scatter plot cannot place.
    expect(renderScatter({ encoding: { x: MONTH, y: [VISITS] } }, SCATTER, THEME)).toEqual({
      kind: "empty",
      missing: ["numericX"],
    });
    const config = { encoding: { x: VISITS, y: [MONTH], series: GONE } };
    expect(renderScatter(config, SCATTER, THEME)).toEqual({
      kind: "empty",
      missing: ["y", "series"],
    });
  });
});

describe("heatmaps", () => {
  it("colors each month and channel cell on a labeled sequential scale", () => {
    const result = heatmap(HEATMAP_CONFIG);
    expect(result.option).toMatchSnapshot();
    expect(result.label).toBe(
      "Heatmap of Visits by Month and Channel, sequential scale from 48 to 102",
    );
    expect(result.option.xAxis).toMatchObject({
      type: "category",
      data: ["January", "February", "March", "April"],
    });
    expect(result.option.yAxis).toMatchObject({ type: "category", data: ["Web", "Mobile"] });
    expect(result.cells).toEqual([
      [0, 0, 72],
      [1, 0, 87],
      [2, 0, 102],
      [3, 0, 93],
      [0, 1, 48],
      [1, 1, 58],
      [2, 1, 68],
      [3, 1, 62],
    ]);
    expect(result.visualMap).toMatchObject({ min: 48, max: 102, text: ["102", "48"] });
    // Light tint of indigo to indigo.
    expect(result.visualMap.inRange.color).toEqual([mix("#4f46c8", "#ffffff", 0.85), "#4f46c8"]);
  });

  it("centers a diverging scale on the midpoint, through the surface color", () => {
    const result = heatmap({ ...HEATMAP_CONFIG, heatmap: { scale: "diverging", midpoint: 60 } });
    expect(result.visualMap).toMatchObject({ min: 18, max: 102, text: ["102", "18"] });
    expect(result.visualMap.inRange.color).toEqual(["#b45309", "#ffffff", "#4f46c8"]);
    expect(result.label).toContain("diverging scale from 18 to 102");
  });

  it("centers a diverging scale on 0 when no midpoint is set", () => {
    const result = heatmap({ ...HEATMAP_CONFIG, heatmap: { scale: "diverging" } });
    expect(result.visualMap).toMatchObject({ min: -102, max: 102 });
  });

  it("keeps the midpoint without using it on a sequential scale", () => {
    const result = heatmap({ ...HEATMAP_CONFIG, heatmap: { scale: "sequential", midpoint: 60 } });
    expect(result.visualMap).toMatchObject({ min: 48, max: 102 });
  });

  it("combines rows that share a cell, or shows the first without aggregation", () => {
    const data = fixture([
      { [MONTH]: "Jan", [CHANNEL]: "Web", [VISITS]: 10 },
      { [MONTH]: "Jan", [CHANNEL]: "Web", [VISITS]: 30 },
      { [MONTH]: "Jan", [CHANNEL]: "Mobile", [VISITS]: null },
    ]);
    expect(heatmap(HEATMAP_CONFIG, data).cells).toEqual([[0, 0, 10]]);
    const summed = { encoding: { ...HEATMAP_CONFIG.encoding, aggregate: "sum" } };
    expect(heatmap(summed, data).cells).toEqual([[0, 0, 40]]);
    const counted = { encoding: { ...HEATMAP_CONFIG.encoding, aggregate: "count" } };
    expect(heatmap(counted, data).cells).toEqual([
      [0, 0, 2],
      [0, 1, 0],
    ]);
  });

  it("still draws a scale when every cell has the same value or none", () => {
    const same = fixture([{ [MONTH]: "Jan", [CHANNEL]: "Web", [VISITS]: 5 }]);
    expect(heatmap(HEATMAP_CONFIG, same).visualMap).toMatchObject({ min: 5, max: 6 });
    const none = fixture([{ [MONTH]: "Jan", [CHANNEL]: "Web", [VISITS]: null }]);
    expect(heatmap(HEATMAP_CONFIG, none).visualMap).toMatchObject({ min: 0, max: 1 });
  });

  it("uses the color scheme for the scale", () => {
    const result = heatmap({ ...HEATMAP_CONFIG, colorScheme: "teal" });
    expect(result.visualMap.inRange.color.at(-1)).toBe("#087f8c");
  });

  it("asks for x, a y field, and a numeric value field", () => {
    expect(renderHeatmap({}, CHANNELS, THEME)).toEqual({
      kind: "empty",
      missing: ["x", "category", "value"],
    });
    const textValue = { encoding: { x: MONTH, y: [CHANNEL], value: MONTH } };
    expect(renderHeatmap(textValue, CHANNELS, THEME)).toEqual({
      kind: "empty",
      missing: ["value"],
    });
    const gone = { encoding: { x: GONE, y: [GONE], value: VISITS } };
    expect(renderHeatmap(gone, CHANNELS, THEME)).toEqual({
      kind: "empty",
      missing: ["x", "category"],
    });
  });
});

describe("chart types", () => {
  it("draws each type with its own renderer", () => {
    const labels = (["bar", "line", "scatter", "heatmap"] as const).map((type) => {
      const config =
        type === "heatmap"
          ? HEATMAP_CONFIG
          : type === "scatter"
            ? { encoding: { x: VISITS, y: [SIGNUPS] } }
            : { encoding: { x: MONTH, y: [VISITS] } };
      const data = type === "heatmap" ? CHANNELS : SCATTER;
      const result = renderChart(type, config, data, THEME, { animation: false });
      return result.kind === "chart" ? result.label.split(" of ")[0] : result.kind;
    });
    expect(labels).toEqual(["Bar chart", "Line chart", "Scatter plot", "Heatmap"]);
  });

  it("mixes two colors channel by channel", () => {
    expect(mix("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mix("#4f46c8", "#ffffff", 0)).toBe("#4f46c8");
    expect(mix("#4f46c8", "#ffffff", 1)).toBe("#ffffff");
  });
});
