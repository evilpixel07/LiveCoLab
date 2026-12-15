import { describe, expect, it } from "vitest";
import { mappingIssues, newMappingIssues } from "./chartMappings.js";

const columns = [
  { id: "n", name: "Amount", type: "number" },
  { id: "t", name: "Region", type: "string" },
  { id: "d", name: "Day", type: "date" },
];

describe("mappingIssues", () => {
  it("needs numbers where each chart type plots values", () => {
    expect(
      mappingIssues("bar", { encoding: { x: "t", y: ["n", "t"], series: "d" } }, columns),
    ).toEqual([{ field: "encoding.y", columnId: "t", reason: "type" }]);
    expect(mappingIssues("scatter", { encoding: { x: "d", y: ["n"] } }, columns)).toEqual([
      { field: "encoding.x", columnId: "d", reason: "type" },
    ]);
    expect(
      mappingIssues("heatmap", { encoding: { x: "t", y: ["d"], value: "t" } }, columns),
    ).toEqual([{ field: "encoding.value", columnId: "t", reason: "type" }]);
  });

  it("finds columns that are gone in mappings, shared filters, and comparison joins", () => {
    const config = {
      encoding: { x: "gone", y: null },
      filters: {
        shared: [
          { columnId: "t", op: "isEmpty" },
          { columnId: "old", op: "isEmpty" },
        ],
      },
      comparison: { joinColumnId: "away" },
    };
    expect(mappingIssues("line", config, columns)).toEqual([
      { field: "encoding.x", columnId: "gone", reason: "missing" },
      { field: "filters.shared", columnId: "old", reason: "missing" },
      { field: "comparison.joinColumnId", columnId: "away", reason: "missing" },
    ]);
    expect(mappingIssues("bar", {}, columns)).toEqual([]);
  });

  it("tells what a change broke from what was already broken", () => {
    const before = [{ field: "encoding.x", columnId: "gone", reason: "missing" as const }];
    const after = [...before, { field: "encoding.y", columnId: "t", reason: "type" as const }];
    expect(newMappingIssues(before, after)).toEqual([after[1]]);
  });
});
