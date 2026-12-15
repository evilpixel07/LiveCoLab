import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  compileExpression,
  EXPRESSION_MAX_DEPTH,
  EXPRESSION_MAX_LENGTH,
  parseExpression,
  type ExpressionColumn,
} from "./expr.js";

const revenue = { id: randomUUID(), name: "revenue", type: "number" };
const unitPrice = { id: randomUUID(), name: "unit price", type: "number" };
const region = { id: randomUUID(), name: "region", type: "string" };
const columns: ExpressionColumn[] = [revenue, unitPrice, region];

/** Compiles against the columns above and evaluates for one row of cells by column ID. */
function run(text: string, data: Record<string, unknown> = {}) {
  const compiled = compileExpression(text, columns);
  if (!compiled.ok) throw new Error(compiled.error.message);
  return compiled.expression.evaluate(data);
}

function refusal(text: string) {
  const compiled = compileExpression(text, columns);
  expect(compiled.ok, text).toBe(false);
  return compiled.ok ? { message: "" } : compiled.error;
}

describe("computed column expressions", () => {
  it("follows arithmetic precedence, parentheses, and unary minus", () => {
    expect(run("2 + 3 * 4")).toBe(14);
    expect(run("(2 + 3) * 4")).toBe(20);
    expect(run("10 - 4 - 3")).toBe(3);
    expect(run("12 / 3 / 2")).toBe(2);
    expect(run("-2 * -(3 + 1)")).toBe(8);
    expect(run("+1.5e2 + .5")).toBe(150.5);
  });

  it("reads number columns by name, or by [name] when the name has spaces", () => {
    expect(run("revenue * 1.2", { [revenue.id]: 100 })).toBeCloseTo(120);
    expect(run("[unit price] * 2 + revenue", { [revenue.id]: 1, [unitPrice.id]: 4 })).toBe(9);
    const compiled = compileExpression("revenue + [unit price] + revenue", columns);
    expect(compiled.ok && compiled.expression.columnIds).toEqual([revenue.id, unitPrice.id]);
  });

  it("evaluates the allowlisted functions", () => {
    expect(run("round(2.345, 2)")).toBe(2.35);
    expect(run("round(1.005, 2)")).toBe(1.01);
    expect(run("round(-2.5)")).toBe(-3);
    expect(run("round(2.5)")).toBe(3);
    expect(run("abs(-4)")).toBe(4);
    expect(run("min(3, 1, 2)")).toBe(1);
    expect(run("max(3, 1, 2)")).toBe(3);
    expect(run("log(1)")).toBe(0);
    expect(run("round(log(100) / log(10), 6)")).toBe(2);
  });

  it("gives an empty cell for empty operands, division by zero, and impossible results", () => {
    expect(run("revenue + 1", {})).toBeNull();
    expect(run("revenue + 1", { [revenue.id]: null })).toBeNull();
    expect(run("revenue + 1", { [revenue.id]: "12" })).toBeNull();
    expect(run("1 / 0")).toBeNull();
    expect(run("log(0)")).toBeNull();
    expect(run("log(-1)")).toBeNull();
    expect(run("1e308 * 10")).toBeNull();
    expect(run("round(1, 11)")).toBeNull();
    expect(run("round(1, 0.5)")).toBeNull();
    // min and max skip empty values, and are empty only when all are.
    expect(run("min(revenue, 5)", {})).toBe(5);
    expect(run("max(revenue, [unit price])", {})).toBeNull();
    expect(Object.is(run("-0"), 0)).toBe(true);
  });

  it("rejects code, property access, and calls outside the allowlist (V-DATA-10-2)", () => {
    expect(refusal('constructor.constructor("x")()')).toEqual({
      message: expect.stringContaining("“.” is not allowed"),
      position: 11,
    });
    expect(refusal("process.exit()").message).toContain("“.” is not allowed");
    expect(refusal("alert(1)").message).toBe(
      "alert() is not an allowed function. Use round, abs, min, max, or log.",
    );
    expect(refusal("toString(1)").message).toContain("not an allowed function");
    expect(refusal("eval(1)").message).toContain("not an allowed function");
    expect(refusal('"a" + 1').message).toContain('“"” is not allowed');
    expect(refusal("revenue = 1").message).toContain("“=” is not allowed");
    expect(refusal("revenue; 1").message).toContain("“;” is not allowed");
    expect(refusal("`x`").message).toContain("is not allowed");
  });

  it("finds names only among the columns: object properties are never reached", () => {
    for (const name of ["constructor", "__proto__", "prototype", "hasOwnProperty", "valueOf"]) {
      expect(refusal(`${name} + 1`)).toEqual({
        message: `There is no column named “${name}”.`,
        position: 0,
      });
    }
    expect(refusal("[constructor] * 2").message).toBe("There is no column named “constructor”.");
  });

  it("rejects unknown and non-number columns with their position", () => {
    expect(refusal("unknown_col + 1")).toEqual({
      message: "There is no column named “unknown_col”.",
      position: 0,
    });
    expect(refusal("revenue + region")).toEqual({
      message: "“region” is not a number column. Cast it to a number first.",
      position: 10,
    });
    expect(refusal("Revenue * 2").message).toBe("There is no column named “Revenue”.");
  });

  it("rejects malformed, empty, overlong, and deeply nested expressions", () => {
    expect(refusal("").message).toBe("Enter an expression.");
    expect(refusal("1 +")).toEqual({ message: "The expression is incomplete.", position: 3 });
    expect(refusal("(1 + 2").message).toBe("Expected “)” here.");
    expect(refusal("1 2").message).toBe("Expected an operator such as + or * here.");
    expect(refusal("* 2").message).toBe("Expected a number or a column name here.");
    expect(refusal("[ ] + 1").message).toBe("Write a column name between [ and ].");
    expect(refusal("[revenue + 1").message).toBe("Close the column name with ].");
    expect(refusal("round()").message).toBe("round() takes 1 or 2 values.");
    expect(refusal("abs(1, 2)").message).toBe("abs() takes 1 value.");
    expect(refusal("min()").message).toBe("min() takes at least 1 value.");
    expect(refusal("1".padEnd(EXPRESSION_MAX_LENGTH + 1, "0")).message).toBe(
      `Use at most ${EXPRESSION_MAX_LENGTH} characters.`,
    );
    const deep = `${"(".repeat(EXPRESSION_MAX_DEPTH + 2)}1${")".repeat(EXPRESSION_MAX_DEPTH + 2)}`;
    expect(refusal(deep).message).toBe("The expression is nested too deeply.");
    expect(
      run(`${"(".repeat(EXPRESSION_MAX_DEPTH - 1)}1${")".repeat(EXPRESSION_MAX_DEPTH - 1)}`),
    ).toBe(1);
    expect(refusal(`${"-".repeat(EXPRESSION_MAX_DEPTH + 2)}1`).message).toBe(
      "The expression is nested too deeply.",
    );
  });

  it("parses into a tree without running anything", () => {
    expect(parseExpression("revenue * 1.2")).toEqual({
      ok: true,
      node: {
        kind: "binary",
        op: "*",
        left: { kind: "column", name: "revenue", position: 0 },
        right: { kind: "number", value: 1.2 },
      },
    });
  });

  it("never uses eval or Function in the parser or the pipeline", () => {
    for (const file of ["./expr.ts", "./transform.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8")
        // Comments may name what the code avoids.
        .replace(/\/\/.*$/gm, "")
        .replace(/\/\*[\s\S]*?\*\//g, "");
      expect(source, file).not.toMatch(/\beval\s*\(/);
      expect(source, file).not.toMatch(/\bFunction\s*\(/);
      expect(source, file).not.toMatch(/\bnew\s+Function\b/);
      expect(source, file).not.toMatch(/\bimport\s*\(/);
    }
  });
});
