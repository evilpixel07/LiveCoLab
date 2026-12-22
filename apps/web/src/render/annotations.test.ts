import type { CellValue } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import {
  hiddenReason,
  marksSeries,
  placeRegion,
  regionFrom,
  seriesKey,
  withMarks,
  type AnnotationPlaces,
  type Mark,
} from "./annotations";
import { renderBarLine } from "./barLine";
import type { ChartData, ChartTheme } from "./common";
import { renderHeatmap, renderScatter } from "./scatterHeatmap";

const THEME: ChartTheme = {
  palette: ["#4F46C8", "#087F8C", "#B45309", "#B72D68", "#2563A6"],
  text: "#555D74",
  gridline: "#DFE3ED",
  surface: "#FFFFFF",
  font: "Inter",
};
const STYLE = {
  accent: "#4F46C8",
  muted: "#555D74",
  onAccent: "#FFFFFF",
  surface: "#FFFFFF",
  font: "Inter",
};

const MONTH = "00000000-0000-4000-8000-000000000001";
const VISITS = "00000000-0000-4000-8000-000000000002";
const SIGNUPS = "00000000-0000-4000-8000-000000000003";
const REGION = "00000000-0000-4000-8000-000000000004";

function fixture(rows: [string, number | null, number | null, string][]): ChartData {
  return {
    columns: [
      { id: MONTH, name: "Month", type: "string" },
      { id: VISITS, name: "Visits", type: "number" },
      { id: SIGNUPS, name: "Sign-ups", type: "number" },
      { id: REGION, name: "Region", type: "string" },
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
  ["March", 60, 14, "South"],
]);

function placesOf(result: { kind: string; places?: AnnotationPlaces }): AnnotationPlaces {
  if (result.kind !== "chart" || result.places === undefined) throw new Error("no places");
  return result.places;
}

const VISITS_KEY = seriesKey([VISITS, null]);

function need<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

describe("bar and line places", () => {
  const config = { encoding: { x: MONTH, y: [VISITS] } };

  it("anchors an unaggregated point to its row, and the marker follows the row's value", () => {
    const places = placesOf(renderBarLine("bar", config, SAMPLE, THEME));
    const anchor = places.anchorAt(0, 2);
    expect(anchor).toEqual({ kind: "point", rowId: "row-2", seriesKey: VISITS_KEY });
    expect(places.place(need(anchor))).toEqual({
      kind: "point",
      x: 2,
      y: 170,
      text: "Visits, March: 170",
    });
    // March's value is edited: the same anchor is drawn at the new value.
    const edited = fixture([
      ["January", 120, 12, "North"],
      ["February", 145, 18, "North"],
      ["March", 200, 21, "North"],
      ["April", 155, 17, "North"],
    ]);
    const after = placesOf(renderBarLine("line", config, edited, THEME));
    expect(after.place(need(anchor))).toMatchObject({ x: 2, y: 200 });
    // The row deleted: nothing to draw.
    const without = { ...SAMPLE, rows: SAMPLE.rows.filter(({ id }) => id !== "row-2") };
    expect(placesOf(renderBarLine("bar", config, without, THEME)).place(need(anchor))).toBeNull();
  });

  it("anchors an aggregated bar to its category and series, stacked on the bars below", () => {
    const stacked = {
      encoding: { x: MONTH, y: [VISITS], series: REGION, aggregate: "sum" },
      bar: { stacked: true },
    };
    const places = placesOf(renderBarLine("bar", stacked, REGIONS, THEME));
    const south = places.anchorAt(1, 0);
    expect(south).toEqual({
      kind: "category",
      columnId: MONTH,
      value: "January",
      seriesKey: seriesKey([VISITS, "South"]),
    });
    // South's January segment ends at North's 120 plus its own 80.
    expect(places.place(need(south))).toMatchObject({ kind: "point", x: 0, y: 200 });
    // The same category is not drawn on a chart without aggregation.
    const each = placesOf(
      renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS], series: REGION } }, REGIONS, THEME),
    );
    expect(each.place(need(south))).toBeNull();
  });

  it("hides a point whose y field is no longer drawn, and draws it again when it is back", () => {
    const anchor = { kind: "point", rowId: "row-1", seriesKey: VISITS_KEY } as const;
    const signups = { encoding: { x: MONTH, y: [SIGNUPS] } };
    expect(placesOf(renderBarLine("bar", signups, SAMPLE, THEME)).place(anchor)).toBeNull();
    expect(placesOf(renderBarLine("bar", config, SAMPLE, THEME)).place(anchor)).not.toBeNull();
  });

  it("places a region over whole categories, and on the value axis by number", () => {
    const places = placesOf(renderBarLine("bar", config, SAMPLE, THEME));
    const months = regionFrom(places.axes, "x", 1.2, 2.4);
    expect(months).toEqual({ kind: "region", axis: "x", from: "February", to: "March" });
    expect(places.place(need(months))).toEqual({
      kind: "region",
      axis: "x",
      from: 1,
      to: 2,
      text: "Month from February to March",
    });
    const values = regionFrom(places.axes, "y", 160.04, 130.01);
    expect(values).toEqual({ kind: "region", axis: "y", from: 130, to: 160 });
    expect(places.place(need(values))).toMatchObject({ axis: "y", from: 130, to: 160 });
    // Ends the axis does not have, or text on a number axis, are not drawn.
    expect(placeRegion(places.axes, { kind: "region", axis: "x", from: "May", to: "June" })).toBe(
      null,
    );
    expect(placeRegion(places.axes, { kind: "region", axis: "y", from: "a", to: "b" })).toBeNull();
  });
});

describe("scatter and heatmap places", () => {
  it("anchors a scatter point to its row", () => {
    const places = placesOf(
      renderScatter({ encoding: { x: VISITS, y: [SIGNUPS] } }, SAMPLE, THEME),
    );
    const anchor = places.anchorAt(0, 1);
    expect(anchor).toEqual({
      kind: "point",
      rowId: "row-1",
      seriesKey: seriesKey([SIGNUPS, null]),
    });
    expect(places.place(need(anchor))).toMatchObject({ kind: "point", x: 145, y: 18 });
  });

  it("anchors a heatmap cell to its row, or with aggregation to its x value and row of cells", () => {
    const config = { encoding: { x: MONTH, y: [REGION], value: VISITS } };
    const places = placesOf(renderHeatmap(config, REGIONS, THEME));
    // Cells go row of cells by row: North's January, February, March, then South's.
    const cell = places.anchorAt(0, 3);
    expect(cell).toEqual({ kind: "point", rowId: "row-1", seriesKey: seriesKey([VISITS]) });
    expect(places.place(need(cell))).toMatchObject({
      x: 0,
      y: 1,
      text: "Visits, January · South: 80",
    });

    const summed = placesOf(
      renderHeatmap({ encoding: { ...config.encoding, aggregate: "sum" } }, REGIONS, THEME),
    );
    const category = summed.anchorAt(0, 3);
    expect(category).toEqual({
      kind: "category",
      columnId: MONTH,
      value: "January",
      seriesKey: seriesKey([VISITS, REGION, "South"]),
    });
    expect(summed.place(need(category))).toMatchObject({ x: 0, y: 1 });
  });
});

describe("why a marker is hidden", () => {
  const rows = SAMPLE.rows;
  const filtered: ChartData = { ...SAMPLE, rows: rows.slice(0, 2), allRows: rows };

  it("says the filters hide a point's row or a category's rows, else the settings", () => {
    expect(hiddenReason({ kind: "point", rowId: "row-3", seriesKey: VISITS_KEY }, filtered)).toBe(
      "filters",
    );
    expect(hiddenReason({ kind: "point", rowId: "row-9", seriesKey: VISITS_KEY }, filtered)).toBe(
      "settings",
    );
    const april = { kind: "category", columnId: MONTH, value: "April", seriesKey: VISITS_KEY };
    expect(hiddenReason(april as never, filtered)).toBe("filters");
    expect(hiddenReason({ ...april, value: "May" } as never, filtered)).toBe("settings");
  });
});

describe("markers", () => {
  const places = placesOf(
    renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS] } }, SAMPLE, THEME),
  );
  const point = need(places.place({ kind: "point", rowId: "row-2", seriesKey: VISITS_KEY }));
  const range = need(places.place({ kind: "region", axis: "x", from: "January", to: "February" }));
  const marks: Mark[] = [
    { id: "a", number: 1, place: point, selected: false, resolved: false },
    { id: "b", number: 2, place: range, selected: true, resolved: false },
  ];

  it("draws ranges under the bars and pins above them, named by their annotations", () => {
    const [ranges, pins] = marksSeries(marks, places.axes, STYLE);
    const layer = { type: "custom", encode: { x: [0, 1], y: [2, 3] } };
    expect(ranges).toMatchObject({ ...layer, id: "annotation-ranges", z: 1 });
    expect(pins).toMatchObject({ ...layer, id: "annotations", z: 10 });
    // Kept by the zoom while any of it is in view; an x range spans no number of the value
    // axis, so its scale is unchanged.
    expect(ranges?.data).toEqual([{ name: "b", value: [0, 1, NaN, NaN] }]);
    expect(pins?.data).toEqual([{ name: "a", value: [2, 2, 170, 170] }]);
  });

  it("adds the markers after the chart's series and keeps the legend to those", () => {
    const result = renderBarLine("bar", { encoding: { x: MONTH, y: [VISITS] } }, SAMPLE, THEME);
    if (result.kind !== "chart") throw new Error("no chart");
    const option = withMarks(result.option, marksSeries(marks, places.axes, STYLE));
    const series = option.series as { id?: string; name?: string }[];
    expect(series.map((s) => s.id ?? s.name)).toEqual([
      "Visits",
      "annotation-ranges",
      "annotations",
    ]);
    expect(option.legend).toMatchObject({ data: ["Visits"] });
  });
});
