import type { PipelineStep, TableColumn } from "@livecolab/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { StepChips } from "./StepChips";
import {
  buildFilterCondition,
  describeSteps,
  explainRemoval,
  parseFilterValue,
  sameSteps,
  withoutFilters,
} from "./steps";

const REGION = "00000000-0000-4000-8000-000000000001";
const REVENUE = "00000000-0000-4000-8000-000000000002";
const DAY = "00000000-0000-4000-8000-000000000003";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const columns: TableColumn[] = [
  { id: REGION, name: "Region", type: "string" },
  { id: REVENUE, name: "Revenue", type: "number" },
  { id: DAY, name: "Day", type: "date" },
];

const steps: PipelineStep[] = [
  { type: "filter", id: id(1), condition: { columnId: REGION, op: "eq", value: "North" } },
  { type: "rename", id: id(2), columnId: REVENUE, name: "Sales" },
  { type: "computed", id: id(3), name: "Gross", expression: "Sales * 1.2" },
  {
    type: "sort",
    id: id(4),
    keys: [
      { columnId: id(3), direction: "desc" },
      { columnId: REGION, direction: "asc" },
    ],
  },
  { type: "dateBucket", id: id(5), columnId: DAY, unit: "week" },
  {
    type: "groupBy",
    id: id(6),
    by: [DAY],
    aggregates: [
      { id: id(7), op: "sum", columnId: REVENUE },
      { id: id(8), op: "count" },
    ],
  },
  { type: "cast", id: id(9), columnId: id(7), to: "string" },
  {
    type: "filter",
    id: id(10),
    condition: { columnId: id(7), op: "between", value: ["1", "9"] },
  },
];

describe("describeSteps", () => {
  it("names each step's columns as they are when it runs", () => {
    expect(describeSteps(columns, steps).map((step) => step.text)).toEqual([
      "Region is “North”",
      "Revenue to Sales",
      "Gross = Sales * 1.2",
      "Gross descending, then Region ascending",
      "Day by week",
      "Day: Sum of Sales, Count",
      "Sum of Sales as text",
      "Sum of Sales between “1” and “9”",
    ]);
  });

  it("says a column is gone rather than show its ID", () => {
    const [text] = describeSteps(columns.slice(1), steps.slice(0, 1)).map((step) => step.text);
    expect(text).toBe("a removed column is “North”");
    expect(text).not.toContain(REGION);
  });

  it("describes each filter operator", () => {
    const filter = (condition: object) =>
      describeSteps(columns, [{ type: "filter", id: id(1), condition } as PipelineStep])[0]?.text;
    expect(filter({ columnId: REVENUE, op: "gt", value: 5 })).toBe("Revenue > 5");
    expect(filter({ columnId: REVENUE, op: "lte", value: 5 })).toBe("Revenue ≤ 5");
    expect(filter({ columnId: REGION, op: "neq", value: "N" })).toBe("Region is not “N”");
    expect(filter({ columnId: REGION, op: "contains", value: "or" })).toBe("Region contains “or”");
    expect(filter({ columnId: REGION, op: "in", value: ["N", "S"] })).toBe(
      "Region is one of “N”, “S”",
    );
    expect(filter({ columnId: REGION, op: "isEmpty" })).toBe("Region is empty");
  });
});

describe("filter values", () => {
  const [region, revenue, day] = columns as [TableColumn, TableColumn, TableColumn];

  it("reads values for the column's type", () => {
    expect(parseFilterValue(" 12.5 ", "number")).toEqual({ ok: true, value: 12.5 });
    expect(parseFilterValue("abc", "number")).toEqual({ ok: false, message: "Enter a number." });
    expect(parseFilterValue("false", "boolean")).toEqual({ ok: true, value: false });
    expect(parseFilterValue("yes", "boolean").ok).toBe(false);
    expect(parseFilterValue("2024-02-01", "date")).toEqual({ ok: true, value: "2024-02-01" });
    expect(parseFilterValue("01/02/2024", "date").ok).toBe(false);
    expect(parseFilterValue("  ", "string")).toEqual({ ok: false, message: "Enter a value." });
  });

  it("builds every operator's condition", () => {
    expect(buildFilterCondition(region, "eq", "North", "")).toEqual({
      ok: true,
      condition: { columnId: REGION, op: "eq", value: "North" },
    });
    expect(buildFilterCondition(revenue, "between", "10", "2")).toEqual({
      ok: true,
      condition: { columnId: REVENUE, op: "between", value: [10, 2] },
    });
    expect(buildFilterCondition(revenue, "in", "1, 2,,3", "")).toEqual({
      ok: true,
      condition: { columnId: REVENUE, op: "in", value: [1, 2, 3] },
    });
    expect(buildFilterCondition(day, "gte", "2024-01-01", "")).toEqual({
      ok: true,
      condition: { columnId: DAY, op: "gte", value: "2024-01-01" },
    });
    expect(buildFilterCondition(region, "isEmpty", "ignored", "")).toEqual({
      ok: true,
      condition: { columnId: REGION, op: "isEmpty" },
    });
    expect(buildFilterCondition(region, "contains", " ", "").ok).toBe(false);
    expect(buildFilterCondition(revenue, "in", "1, x", "")).toEqual({
      ok: false,
      message: "Enter a number.",
    });
    expect(buildFilterCondition(revenue, "between", "1", "").ok).toBe(false);
    const flag: TableColumn = { id: REGION, name: "Done", type: "boolean" };
    expect(buildFilterCondition(flag, "gt", "true", "")).toEqual({
      ok: false,
      message: "True/false values have no order. Use equals instead.",
    });
  });
});

describe("StepChips", () => {
  it("offers removal only with onRemove and marks the failing step and cast notes", () => {
    const readOnly = renderToStaticMarkup(createElement(StepChips, { columns, steps }));
    expect(readOnly).not.toContain("<button");
    expect(readOnly).toContain("1. Filter");

    const editable = renderToStaticMarkup(
      createElement(StepChips, {
        columns,
        steps: steps.slice(0, 2),
        failedStep: { stepId: id(2), message: "There is no column named “x”." },
        notes: [{ stepId: id(1), code: "cast_emptied", count: 3 }],
        onRemove: () => undefined,
      }),
    );
    expect(editable).toContain('aria-label="Remove step 1: Filter, Region is “North”"');
    expect(editable).toContain("step-chip-failed");
    expect(editable).toContain("There is no column named “x”.");
    expect(editable).toContain("3 values left empty");
  });
});

it("withoutFilters keeps every other step in order", () => {
  expect(withoutFilters(steps).map((step) => step.id)).toEqual([
    id(2),
    id(3),
    id(4),
    id(5),
    id(6),
    id(9),
  ]);
});

it("sameSteps ignores key order but not values or step order", () => {
  const reordered = JSON.parse(
    JSON.stringify(steps, (_key, value: unknown) =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse())
        : value,
    ),
  ) as PipelineStep[];
  expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(steps));
  expect(sameSteps(reordered, steps)).toBe(true);
  expect(sameSteps(steps.slice(1), steps)).toBe(false);
  expect(sameSteps([...steps].reverse(), steps)).toBe(false);
  expect(
    sameSteps(
      steps,
      steps.map((step) => (step.type === "rename" ? { ...step, name: "X" } : step)),
    ),
  ).toBe(false);
});

describe("explainRemoval", () => {
  const MOVES =
    "Steps can’t be edited or reordered: to change one, remove it and add it again, which puts it at the end.";

  it("allows removing a step nothing later depends on", () => {
    expect(explainRemoval(columns, steps, 0)).toBeNull();
    expect(explainRemoval(columns, steps, 4)).toBeNull();
    expect(explainRemoval(columns, steps, 7)).toBeNull();
  });

  it("names the later step that depends on the one being removed", () => {
    expect(explainRemoval(columns, steps, 1)).toBe(
      `Step 2 (Rename column: Revenue to Sales) can’t be removed while step 3 (Computed column: Gross = Sales * 1.2) depends on it. Remove step 3 first. ${MOVES}`,
    );
    expect(explainRemoval(columns, steps, 2)).toBe(
      `Step 3 (Computed column: Gross = Sales * 1.2) can’t be removed while step 4 (Sort: Gross descending, then Region ascending) depends on it. Remove step 4 first. ${MOVES}`,
    );
    expect(explainRemoval(columns, steps, 5)).toMatch(
      /^Step 6 \(Group by: Day: Sum of Sales, Count\) can’t be removed while step 7 \(Change column type: /,
    );
  });

  it("asks to remove a step that already cannot run first", () => {
    const withoutRegion = columns.slice(1);
    expect(explainRemoval(withoutRegion, steps.slice(0, 3), 1)).toMatch(
      /^Step 1 \(Filter: a removed column is “North”\) cannot run: This step uses a column that is no longer in the data\..* Remove it first; the steps can’t be saved until every step runs\.$/,
    );
    expect(explainRemoval(withoutRegion, steps.slice(0, 3), 0)).toBeNull();
  });
});
