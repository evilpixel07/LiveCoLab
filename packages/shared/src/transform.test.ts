import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FilterCondition } from "./chartConfig.js";
import {
  applyPipeline,
  bucketDate,
  checkPipeline,
  MAX_PIPELINE_STEPS,
  pipelineSchema,
  type PipelineStep,
  type Table,
  type TableCell,
} from "./transform.js";

// Fixture: eight sales rows (row IDs r1..r8). Row r6 has no revenue and no region.
const col = {
  date: randomUUID(),
  region: randomUUID(),
  product: randomUUID(),
  revenue: randomUUID(),
  units: randomUUID(),
  paid: randomUUID(),
};
const fixture: Table = {
  columns: [
    { id: col.date, name: "date", type: "date" },
    { id: col.region, name: "region", type: "string" },
    { id: col.product, name: "product", type: "string" },
    { id: col.revenue, name: "revenue", type: "number" },
    { id: col.units, name: "units", type: "number" },
    { id: col.paid, name: "paid", type: "boolean" },
  ],
  rows: (
    [
      ["2024-01-01", "North", "Tea", 100, 4, true],
      ["2024-01-03", "South", "Coffee", 250, 5, false],
      ["2024-01-07", "North", "Coffee", 80, 2, true],
      ["2024-01-08", "East", "tea leaves", 40, 1, true],
      ["2024-01-15", "South", "Tea", 120, 3, false],
      ["2024-01-31", null, "Coffee", null, 6, true],
      ["2024-02-01", "North", "Tea", 100, 2, false],
      ["2024-02-29", "East", "Cocoa", 60, 3, true],
    ] as const
  ).map((cells, index) => ({
    id: `r${index + 1}`,
    data: Object.fromEntries(
      [col.date, col.region, col.product, col.revenue, col.units, col.paid].map((id, at) => [
        id,
        cells[at],
      ]),
    ),
  })),
};

const id = () => randomUUID();

function apply(steps: PipelineStep[], table: Table = fixture) {
  const parsed = pipelineSchema.parse(steps);
  const result = applyPipeline(table, parsed);
  if (!result.ok) throw new Error(result.error.message);
  return result;
}

function failure(steps: PipelineStep[], table: Table = fixture) {
  const result = applyPipeline(table, pipelineSchema.parse(steps));
  expect(result.ok).toBe(false);
  return result.ok ? null : result.error;
}

const ids = (table: Table) => table.rows.map((row) => row.id);
const column = (table: Table, columnId: string) =>
  table.rows.map((row) => row.data[columnId] as TableCell);

describe("filter", () => {
  const filtered = (condition: FilterCondition) =>
    ids(apply([{ type: "filter", id: id(), condition }]).table);

  it("applies each operator (V-DATA-08-1)", () => {
    expect(filtered({ columnId: col.region, op: "eq", value: "North" })).toEqual([
      "r1",
      "r3",
      "r7",
    ]);
    // Not equal keeps empty cells.
    expect(filtered({ columnId: col.region, op: "neq", value: "North" })).toEqual([
      "r2",
      "r4",
      "r5",
      "r6",
      "r8",
    ]);
    expect(filtered({ columnId: col.revenue, op: "gt", value: 100 })).toEqual(["r2", "r5"]);
    expect(filtered({ columnId: col.revenue, op: "gte", value: 100 })).toEqual([
      "r1",
      "r2",
      "r5",
      "r7",
    ]);
    expect(filtered({ columnId: col.revenue, op: "lt", value: 80 })).toEqual(["r4", "r8"]);
    expect(filtered({ columnId: col.revenue, op: "lte", value: 80 })).toEqual(["r3", "r4", "r8"]);
    expect(filtered({ columnId: col.revenue, op: "between", value: [60, 100] })).toEqual([
      "r1",
      "r3",
      "r7",
      "r8",
    ]);
    // Bounds in either order; dates compare as YYYY-MM-DD text.
    expect(filtered({ columnId: col.revenue, op: "between", value: [100, 60] })).toEqual([
      "r1",
      "r3",
      "r7",
      "r8",
    ]);
    expect(
      filtered({ columnId: col.date, op: "between", value: ["2024-01-07", "2024-01-31"] }),
    ).toEqual(["r3", "r4", "r5", "r6"]);
    expect(filtered({ columnId: col.date, op: "gte", value: "2024-02-01" })).toEqual(["r7", "r8"]);
    // Contains ignores case.
    expect(filtered({ columnId: col.product, op: "contains", value: "TEA" })).toEqual([
      "r1",
      "r4",
      "r5",
      "r7",
    ]);
    expect(filtered({ columnId: col.product, op: "in", value: ["Cocoa", "Coffee"] })).toEqual([
      "r2",
      "r3",
      "r6",
      "r8",
    ]);
    expect(filtered({ columnId: col.revenue, op: "isEmpty" })).toEqual(["r6"]);
    expect(filtered({ columnId: col.paid, op: "eq", value: false })).toEqual(["r2", "r5", "r7"]);
  });

  it("compares typed values: the number 100 never equals the text 100", () => {
    const text: Table = {
      columns: [{ id: col.region, name: "code", type: "string" }],
      rows: [
        { id: "a", data: { [col.region]: "100" } },
        { id: "b", data: { [col.region]: 100 } },
      ],
    };
    const eq = apply(
      [{ type: "filter", id: id(), condition: { columnId: col.region, op: "eq", value: "100" } }],
      text,
    );
    expect(ids(eq.table)).toEqual(["a"]);
  });

  it("refuses values of the wrong kind for the column, and order on true/false", () => {
    expect(
      failure([
        { type: "filter", id: id(), condition: { columnId: col.revenue, op: "eq", value: "100" } },
      ])?.message,
    ).toBe("“revenue” holds a number; filter it with a number.");
    expect(
      failure([
        { type: "filter", id: id(), condition: { columnId: col.region, op: "gt", value: 3 } },
      ])?.message,
    ).toBe("“region” holds text; filter it with text.");
    expect(
      failure([{ type: "filter", id: id(), condition: { columnId: col.paid, op: "lt", value: 1 } }])
        ?.message,
    ).toBe("“paid” holds true or false, which has no order. Use equals or is empty.");
  });

  it("never adds rows and keeps the survivors in order (property)", () => {
    const cell = fc.oneof(fc.integer({ min: -5, max: 5 }), fc.constant(null));
    fc.assert(
      fc.property(
        fc.array(cell, { maxLength: 60 }),
        fc.integer({ min: -5, max: 5 }),
        (cells, bound) => {
          const table: Table = {
            columns: [{ id: col.units, name: "units", type: "number" }],
            rows: cells.map((value, index) => ({ id: `r${index}`, data: { [col.units]: value } })),
          };
          for (const op of ["gt", "lte", "neq"] as const) {
            const out = ids(
              apply(
                [
                  {
                    type: "filter",
                    id: id(),
                    condition: { columnId: col.units, op, value: bound },
                  },
                ],
                table,
              ).table,
            );
            expect(out.length).toBeLessThanOrEqual(table.rows.length);
            // A subsequence of the input: same relative order, no new or repeated rows.
            const positions = out.map((rowId) => Number(rowId.slice(1)));
            expect([...positions].sort((a, b) => a - b)).toEqual(positions);
            expect(new Set(positions).size).toBe(positions.length);
          }
        },
      ),
    );
  });
});

describe("sort", () => {
  it("sorts by several keys, each ascending or descending, empty cells last (V-DATA-09-1)", () => {
    const sorted = apply([
      {
        type: "sort",
        id: id(),
        keys: [
          { columnId: col.region, direction: "asc" },
          { columnId: col.revenue, direction: "desc" },
        ],
      },
    ]).table;
    // East (60, 40), North (100, 100 tie in input order, 80), South (250, 120), then empty.
    expect(ids(sorted)).toEqual(["r8", "r4", "r1", "r7", "r3", "r2", "r5", "r6"]);
    const descending = apply([
      { type: "sort", id: id(), keys: [{ columnId: col.revenue, direction: "desc" }] },
    ]).table;
    expect(column(descending, col.revenue)).toEqual([250, 120, 100, 100, 80, 60, 40, null]);
  });

  it("orders text by letters first, then case, the same everywhere", () => {
    const sorted = apply([
      { type: "sort", id: id(), keys: [{ columnId: col.product, direction: "asc" }] },
    ]).table;
    expect(column(sorted, col.product)).toEqual([
      "Cocoa",
      "Coffee",
      "Coffee",
      "Coffee",
      "Tea",
      "Tea",
      "Tea",
      "tea leaves",
    ]);
  });

  it("keeps the original order of ties in both directions (property)", () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.integer({ min: 0, max: 3 }), fc.constant(null)), { maxLength: 80 }),
        fc.constantFrom("asc" as const, "desc" as const),
        (keys, direction) => {
          const table: Table = {
            columns: [{ id: col.units, name: "units", type: "number" }],
            rows: keys.map((value, index) => ({ id: String(index), data: { [col.units]: value } })),
          };
          const out = apply(
            [{ type: "sort", id: id(), keys: [{ columnId: col.units, direction }] }],
            table,
          ).table.rows;
          expect(out).toHaveLength(table.rows.length);
          for (let i = 1; i < out.length; i += 1) {
            const before = out[i - 1]?.data[col.units];
            const after = out[i]?.data[col.units];
            if (before === after) {
              expect(Number(out[i - 1]?.id)).toBeLessThan(Number(out[i]?.id));
            }
          }
        },
      ),
    );
  });
});

describe("rename, cast, and computed columns (V-DATA-10-1)", () => {
  it("renames a column; later steps still name it by ID", () => {
    const result = apply([
      { type: "rename", id: id(), columnId: col.revenue, name: "  Sales " },
      { type: "filter", id: id(), condition: { columnId: col.revenue, op: "gt", value: 100 } },
    ]);
    expect(result.table.columns[3]).toEqual({ id: col.revenue, name: "Sales", type: "number" });
    expect(ids(result.table)).toEqual(["r2", "r5"]);
    expect(
      failure([{ type: "rename", id: id(), columnId: col.revenue, name: "units" }])?.message,
    ).toBe("Another column is already named “units”.");
  });

  it("casts with the import rules and reports how many values it left empty", () => {
    const step = id();
    const toText = apply([{ type: "cast", id: step, columnId: col.revenue, to: "string" }]);
    expect(toText.table.columns[3]?.type).toBe("string");
    expect(column(toText.table, col.revenue).slice(0, 3)).toEqual(["100", "250", "80"]);
    expect(toText.notes).toEqual([]);

    const back = apply([
      { type: "cast", id: id(), columnId: col.revenue, to: "string" },
      { type: "cast", id: step, columnId: col.revenue, to: "number" },
    ]);
    expect(column(back.table, col.revenue)).toEqual(column(fixture, col.revenue));

    const toNumber = apply([{ type: "cast", id: step, columnId: col.region, to: "number" }]);
    expect(column(toNumber.table, col.region).every((cell) => cell === null)).toBe(true);
    expect(toNumber.notes).toEqual([{ stepId: step, code: "cast_emptied", count: 7 }]);

    const slash: Table = {
      columns: [{ id: col.date, name: "when", type: "string" }],
      rows: [{ id: "a", data: { [col.date]: "03/04/2024" } }],
    };
    const dmy = apply(
      [{ type: "cast", id: id(), columnId: col.date, to: "date", dateOrder: "dmy" }],
      slash,
    );
    expect(column(dmy.table, col.date)).toEqual(["2024-04-03"]);
    const flag = apply([{ type: "cast", id: id(), columnId: col.paid, to: "string" }]);
    expect(column(flag.table, col.paid)[0]).toBe("true");
  });

  it("adds a computed column `revenue * 1.2` whose ID is the step's", () => {
    const step = id();
    const result = apply([
      { type: "computed", id: step, name: "with tax", expression: "revenue * 1.2" },
      { type: "sort", id: id(), keys: [{ columnId: step, direction: "desc" }] },
    ]);
    expect(result.table.columns.at(-1)).toEqual({ id: step, name: "with tax", type: "number" });
    expect(
      column(result.table, step).map((value) =>
        value === null ? null : Number((value as number).toFixed(6)),
      ),
    ).toEqual([300, 144, 120, 120, 96, 72, 48, null]);
  });

  it("reports a refused expression with its step and position", () => {
    const step = id();
    expect(
      failure([
        { type: "rename", id: id(), columnId: col.units, name: "qty" },
        { type: "computed", id: step, name: "x", expression: "revenue * units" },
      ]),
    ).toEqual({
      stepId: step,
      stepIndex: 1,
      message: "There is no column named “units”.",
      position: 10,
    });
    expect(
      failure([{ type: "computed", id: id(), name: "region", expression: "1" }])?.message,
    ).toBe("Another column is already named “region”.");
  });
});

describe("group by (V-DATA-10-1)", () => {
  it("keeps the unit of aggregated values, but not of counts", () => {
    const [place, high] = [id(), id()];
    const result = applyPipeline(
      {
        columns: [
          { id: place, name: "Place", type: "string" },
          { id: high, name: "High", type: "number", unit: "°C" },
        ],
        rows: [{ id: id(), data: { [place]: "Paris", [high]: 11 } }],
      },
      [
        {
          type: "groupBy",
          id: id(),
          by: [place],
          aggregates: [
            { id: id(), op: "avg", columnId: high },
            { id: id(), op: "count", columnId: high },
          ],
        },
      ],
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.table.columns.map((c) => [c.name, c.unit])).toEqual([
      ["Place", undefined],
      ["Average of High", "°C"],
      ["Count of High", undefined],
    ]);
  });

  it("groups in order of first appearance with each aggregate, skipping empty cells", () => {
    const [sum, avg, min, max, count, filled, first] = [id(), id(), id(), id(), id(), id(), id()];
    const result = apply([
      {
        type: "groupBy",
        id: id(),
        by: [col.product],
        aggregates: [
          { id: sum, op: "sum", columnId: col.revenue },
          { id: avg, op: "avg", columnId: col.revenue },
          { id: min, op: "min", columnId: col.units },
          { id: max, op: "max", columnId: col.revenue, name: "Top" },
          { id: count, op: "count" },
          { id: filled, op: "count", columnId: col.revenue },
          { id: first, op: "min", columnId: col.date },
        ],
      },
    ]);
    expect(result.table.columns.map((c) => [c.name, c.type])).toEqual([
      ["product", "string"],
      ["Sum of revenue", "number"],
      ["Average of revenue", "number"],
      ["Min of units", "number"],
      ["Top", "number"],
      ["Count", "number"],
      ["Count of revenue", "number"],
      ["Min of date", "date"],
    ]);
    // A group's row takes the ID of its first row.
    expect(result.table.rows).toEqual([
      {
        id: "r1",
        data: {
          [col.product]: "Tea",
          [sum]: 320,
          [avg]: 320 / 3,
          [min]: 2,
          [max]: 120,
          [count]: 3,
          [filled]: 3,
          [first]: "2024-01-01",
        },
      },
      {
        id: "r2",
        data: {
          [col.product]: "Coffee",
          [sum]: 330,
          [avg]: 165,
          [min]: 2,
          [max]: 250,
          [count]: 3,
          [filled]: 2,
          [first]: "2024-01-03",
        },
      },
      {
        id: "r4",
        data: {
          [col.product]: "tea leaves",
          [sum]: 40,
          [avg]: 40,
          [min]: 1,
          [max]: 40,
          [count]: 1,
          [filled]: 1,
          [first]: "2024-01-08",
        },
      },
      {
        id: "r8",
        data: {
          [col.product]: "Cocoa",
          [sum]: 60,
          [avg]: 60,
          [min]: 3,
          [max]: 60,
          [count]: 1,
          [filled]: 1,
          [first]: "2024-02-29",
        },
      },
    ]);
  });

  it("groups by several columns, empty values as their own group", () => {
    const total = id();
    const result = apply([
      {
        type: "groupBy",
        id: id(),
        by: [col.region, col.paid],
        aggregates: [{ id: total, op: "sum", columnId: col.revenue }],
      },
    ]);
    expect(
      result.table.rows.map((row) => [row.data[col.region], row.data[col.paid], row.data[total]]),
    ).toEqual([
      ["North", true, 180],
      ["South", false, 370],
      ["East", true, 100],
      [null, true, null],
      ["North", false, 100],
    ]);
  });

  it("refuses aggregates the column cannot take, and clashing names", () => {
    expect(
      failure([
        {
          type: "groupBy",
          id: id(),
          by: [col.product],
          aggregates: [{ id: id(), op: "sum", columnId: col.region }],
        },
      ])?.message,
    ).toBe("Sum needs a number column; “region” is not one.");
    expect(
      failure([
        {
          type: "groupBy",
          id: id(),
          by: [col.product],
          aggregates: [{ id: id(), op: "max", columnId: col.paid }],
        },
      ])?.message,
    ).toBe("Max needs a number or date column; “paid” is neither.");
    expect(
      failure([
        {
          type: "groupBy",
          id: id(),
          by: [col.product],
          aggregates: [{ id: id(), op: "count", name: "product" }],
        },
      ])?.message,
    ).toBe("Another column is already named “product”.");
  });
});

describe("date bucket (V-DATA-10-1)", () => {
  it("buckets dates by day, ISO week (Monday), and month", () => {
    const bucket = (unit: "day" | "week" | "month") =>
      column(apply([{ type: "dateBucket", id: id(), columnId: col.date, unit }]).table, col.date);
    expect(bucket("day")).toEqual(column(fixture, col.date));
    expect(bucket("week")).toEqual([
      "2024-01-01",
      "2024-01-01",
      "2024-01-01",
      "2024-01-08",
      "2024-01-15",
      "2024-01-29",
      "2024-01-29",
      "2024-02-26",
    ]);
    expect(bucket("month")).toEqual([
      "2024-01-01",
      "2024-01-01",
      "2024-01-01",
      "2024-01-01",
      "2024-01-01",
      "2024-01-01",
      "2024-02-01",
      "2024-02-01",
    ]);
    // Across a year end, and for years below 100.
    expect(bucketDate("2025-01-05", "week")).toBe("2024-12-30");
    // 15 March 50 was a Tuesday (Zeller's congruence), so its week starts on the 14th.
    expect(bucketDate("0050-03-15", "week")).toBe("0050-03-14");
    expect(bucketDate("not a date", "month")).toBeNull();
  });

  it("feeds a group-by: weekly revenue", () => {
    const total = id();
    const result = apply([
      { type: "dateBucket", id: id(), columnId: col.date, unit: "week" },
      {
        type: "groupBy",
        id: id(),
        by: [col.date],
        aggregates: [{ id: total, op: "sum", columnId: col.revenue }],
      },
    ]);
    expect(result.table.rows.map((row) => [row.data[col.date], row.data[total]])).toEqual([
      ["2024-01-01", 430],
      ["2024-01-08", 40],
      ["2024-01-15", 120],
      ["2024-01-29", 100],
      ["2024-02-26", 60],
    ]);
  });

  it("needs a date column", () => {
    expect(
      failure([{ type: "dateBucket", id: id(), columnId: col.product, unit: "month" }])?.message,
    ).toBe("“product” is not a date column. Cast it to a date first.");
  });
});

describe("pipeline", () => {
  it("leaves its input unchanged", () => {
    const before = structuredClone(fixture);
    apply([
      { type: "cast", id: id(), columnId: col.revenue, to: "string" },
      { type: "computed", id: id(), name: "double", expression: "units * 2" },
      { type: "sort", id: id(), keys: [{ columnId: col.units, direction: "desc" }] },
    ]);
    expect(fixture).toEqual(before);
  });

  it("names the step that uses a column an earlier step removed", () => {
    const step = id();
    const error = failure([
      {
        type: "groupBy",
        id: id(),
        by: [col.region],
        aggregates: [{ id: id(), op: "count" }],
      },
      { type: "filter", id: step, condition: { columnId: col.product, op: "isEmpty" } },
    ]);
    expect(error).toMatchObject({ stepId: step, stepIndex: 1 });
    expect(error?.message).toContain("uses a column that is no longer in the data");
    expect(error?.message).not.toMatch(/[0-9a-f]{8}-/);
  });

  it("checks steps against the columns without rows", () => {
    const step = id();
    const check = checkPipeline(fixture.columns, [
      { type: "computed", id: step, name: "price", expression: "revenue / units" },
      { type: "rename", id: id(), columnId: col.units, name: "qty" },
    ]);
    expect(check.ok && check.columns.map((c) => c.name)).toEqual([
      "date",
      "region",
      "product",
      "revenue",
      "qty",
      "paid",
      "price",
    ]);
  });

  it("validates steps with Zod: types, IDs, limits, and required fields", () => {
    const filter = { type: "filter", id: id(), condition: { columnId: col.region, op: "isEmpty" } };
    expect(pipelineSchema.safeParse([filter]).success).toBe(true);
    expect(pipelineSchema.safeParse([{ ...filter, type: "eval" }]).success).toBe(false);
    expect(pipelineSchema.safeParse([{ ...filter, extra: 1 }]).success).toBe(false);
    expect(pipelineSchema.safeParse([filter, filter]).success).toBe(false);
    expect(pipelineSchema.safeParse([{ ...filter, id: "not-a-uuid" }]).success).toBe(false);
    expect(
      pipelineSchema.safeParse(
        Array.from({ length: MAX_PIPELINE_STEPS + 1 }, () => ({ ...filter, id: id() })),
      ).success,
    ).toBe(false);
    expect(
      pipelineSchema.safeParse([
        { type: "groupBy", id: id(), by: [col.region], aggregates: [{ id: id(), op: "sum" }] },
      ]).success,
    ).toBe(false);
    expect(
      pipelineSchema.safeParse([
        {
          type: "sort",
          id: id(),
          keys: [
            { columnId: col.region, direction: "asc" },
            { columnId: col.region, direction: "desc" },
          ],
        },
      ]).success,
    ).toBe(false);
    expect(
      pipelineSchema.safeParse([{ type: "rename", id: id(), columnId: col.region, name: "  " }])
        .success,
    ).toBe(false);
  });
});
