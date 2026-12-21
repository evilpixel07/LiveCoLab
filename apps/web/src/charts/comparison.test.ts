import { isValidChartConfig, switchChartType, type Comparison } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import {
  comparisonLayer,
  comparisonNames,
  comparisonOf,
  draftOf,
  filterLayer,
  suggestDraft,
} from "./comparison";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const DATASET = id(9);
const OWN = [
  { id: id(1), name: "Day", type: "date" },
  { id: id(2), name: "Visits", type: "number" },
  { id: id(3), name: "Region", type: "string" },
];
const OTHER = [
  { id: id(4), name: "Plan", type: "number" },
  { id: id(5), name: "Start", type: "date" },
  { id: id(6), name: "day", type: "date" },
  { id: id(7), name: "Visits", type: "number" },
  { id: id(8), name: "Region", type: "string" },
];
const ENCODING = { x: id(1), y: [id(2)], value: null };
const other = { datasetId: DATASET, columns: OTHER };

describe("choosing a comparison", () => {
  it("starts from the fields with the same names, which can be saved as they are", () => {
    const draft = suggestDraft("line", ENCODING, OWN, other);
    expect(draft).toMatchObject({ join: id(1), otherJoin: id(6), y: [id(7)], layout: "overlay" });
    const result = comparisonOf("line", draft, OWN, OTHER);
    if (!result.ok) throw new Error(result.needs);
    expect(isValidChartConfig("line", { comparison: result.comparison })).toBe(true);
    expect(draftOf(result.comparison)).toEqual(draft);
  });

  it("fits a heatmap and a scatter plot", () => {
    const heatmap = { x: id(1), y: [id(3)], value: id(2) };
    const draft = suggestDraft("heatmap", heatmap, OWN, other);
    expect(draft).toMatchObject({ y: [id(7)], category: id(8), layout: "side-by-side" });
    const result = comparisonOf("heatmap", draft, OWN, OTHER);
    if (!result.ok) throw new Error(result.needs);
    const { comparison } = result;
    expect(isValidChartConfig("heatmap", { comparison })).toBe(true);
    // Only a heatmap has a y field for it; a switch to another type drops that.
    expect(isValidChartConfig("line", { comparison })).toBe(false);
    expect(isValidChartConfig("line", switchChartType({ comparison }, "line"))).toBe(true);

    const points = suggestDraft("scatter", { ...ENCODING, x: id(2) }, OWN, other);
    expect(comparisonOf("scatter", points, OWN, OTHER).ok).toBe(true);
    const dates = { ...points, join: id(1), otherJoin: id(6) };
    expect(comparisonOf("scatter", dates, OWN, OTHER)).toEqual({
      ok: false,
      needs: "A scatter plot needs number fields to match on.",
    });
  });

  it("stays valid when a chart with several values becomes a heatmap", () => {
    const comparison = {
      datasetId: DATASET,
      joinColumnId: id(1),
      comparisonJoinColumnId: id(6),
      y: [id(4), id(7)],
      layout: "side-by-side",
    };
    expect(isValidChartConfig("bar", { comparison })).toBe(true);
    const switched = switchChartType({ comparison }, "heatmap");
    expect(isValidChartConfig("heatmap", switched)).toBe(true);
    expect(switched.comparison).toMatchObject({ y: [id(4)] });
  });

  it("says what is missing, such as match fields of one type or a value", () => {
    const draft = suggestDraft("bar", ENCODING, OWN, other);
    const needs = (change: object, type: "bar" | "heatmap" = "bar") => {
      const result = comparisonOf(type, { ...draft, ...change }, OWN, OTHER);
      return result.ok ? null : result.needs;
    };
    expect(needs({})).toBeNull();
    expect(needs({ otherJoin: id(4) })).toMatch(/same type/);
    expect(needs({ join: null })).toMatch(/match field/);
    expect(needs({ y: [id(8)] })).toMatch(/value field/);
    expect(needs({}, "heatmap")).toMatch(/y field/);
  });

  it("asks the editor for a heatmap's y field it cannot match by name and type", () => {
    const heatmap = { x: id(1), y: [id(3)], value: id(2) };
    const needs = (columns: typeof OTHER, category?: string | null) => {
      const draft = suggestDraft("heatmap", heatmap, OWN, { datasetId: DATASET, columns });
      const chosen = category === undefined ? draft : { ...draft, category };
      const result = comparisonOf("heatmap", chosen, OWN, columns, id(3));
      return { category: chosen.category, needs: result.ok ? null : result.needs };
    };
    // Named Region and text: taken as it is.
    expect(needs(OTHER)).toEqual({ category: id(8), needs: null });
    // Named Region but a number: not taken, and the editor is asked.
    const numbered = OTHER.map((column) =>
      column.id === id(8) ? { ...column, type: "number" } : column,
    );
    expect(needs(numbered)).toEqual({
      category: null,
      needs: "Choose the comparison y field: no field matches Region by name and type.",
    });
    // No field of that name: never a guess.
    const renamed = OTHER.map((column) =>
      column.id === id(8) ? { ...column, name: "Area" } : column,
    );
    expect(needs(renamed).category).toBeNull();
    // Chosen by hand: a field of another type is refused, one that is gone too.
    expect(needs(OTHER, id(5)).needs).toBe(
      "The comparison y field must have the same type as Region (text). Choose another y field.",
    );
    expect(needs(OTHER, id(9)).needs).toMatch(/is gone/);
    expect(needs(renamed, id(8)).needs).toBeNull();
  });

  it("hides a saved heatmap comparison whose y field no longer fits", () => {
    const saved: Comparison = {
      datasetId: DATASET,
      joinColumnId: id(1),
      comparisonJoinColumnId: id(6),
      y: [id(7)],
      category: id(8),
      layout: "side-by-side",
    };
    const own = { name: "Sales", columns: OWN, y: id(3) };
    const fit = (columns: typeof OTHER) =>
      comparisonLayer("heatmap", saved, own, { name: "Plan", columns, rows: [] });
    expect(fit(OTHER).ok).toBe(true);
    const changed = fit(
      OTHER.map((column) => (column.id === id(8) ? { ...column, type: "date" } : column)),
    );
    expect(changed).toEqual({
      ok: false,
      needs:
        "The comparison y field must have the same type as Region (text). Choose another y field.",
    });
  });
});

describe("the layer to draw", () => {
  const saved: Comparison = {
    datasetId: DATASET,
    joinColumnId: id(1),
    comparisonJoinColumnId: id(6),
    y: [id(4)],
    layout: "overlay",
  };
  const own = { name: "Sales", columns: OWN, y: null };
  const rows = ["2026-01-01", "2026-01-02", "2026-01-03"].map((day, index) => ({
    id: `row-${index}`,
    data: { [id(6)]: day, [id(4)]: index },
  }));

  it("stops fitting when a field is gone", () => {
    const fits = (columns: typeof OTHER) =>
      comparisonLayer("bar", saved, own, { name: "Plan", columns, rows }).ok;
    expect(fits(OTHER)).toBe(true);
    expect(fits(OTHER.filter((column) => column.id !== id(6)))).toBe(false);
    expect(comparisonNames("Sales", "Plan")).toEqual(["Sales", "Plan"]);
    expect(comparisonNames("Sales", "Sales")).toEqual(["Sales", "Sales (comparison)"]);
  });

  it("is narrowed by filters on the match field only", () => {
    const result = comparisonLayer("bar", saved, own, { name: "Plan", columns: OTHER, rows });
    if (!result.ok) throw new Error(result.needs);
    const shown = (...filters: Parameters<typeof filterLayer>[2][number][]) =>
      filterLayer(result.layer, OTHER, filters).rows.map((row) => row.id);
    expect(shown({ columnId: id(1), op: "gte", value: "2026-01-02" })).toEqual(["row-1", "row-2"]);
    expect(shown({ columnId: id(2), op: "gte", value: 999 })).toEqual(["row-0", "row-1", "row-2"]);
    expect(shown({ columnId: id(3), op: "eq", value: "x" })).toHaveLength(3);
  });
});
