import { describe, expect, it } from "vitest";
import { castImportCell, numberLosesPrecision, slashDateOrders } from "./imports.js";

// The one cast the upload's validation, the confirm, and the import preview share (D38).

describe("castImportCell", () => {
  it("casts numbers, booleans, and text, and refuses what does not fit", () => {
    expect(castImportCell("-1.5e3", { type: "number" })).toBe(-1500);
    expect(castImportCell("007", { type: "number" })).toBe(7);
    expect(castImportCell("1,234", { type: "number" })).toBeUndefined();
    expect(castImportCell("NaN", { type: "number" })).toBeUndefined();
    expect(castImportCell("1e999", { type: "number" })).toBeUndefined();
    expect(castImportCell("FALSE", { type: "boolean" })).toBe(false);
    expect(castImportCell("yes", { type: "boolean" })).toBeUndefined();
    expect(castImportCell("anything", { type: "string" })).toBe("anything");
  });

  it("reads YYYY-MM-DD on its own and slash dates only in the chosen order", () => {
    expect(castImportCell("2024-02-29", { type: "date" })).toBe("2024-02-29");
    expect(castImportCell("2023-02-29", { type: "date" })).toBeUndefined();
    expect(castImportCell("2024-01-01T10:00:00Z", { type: "date" })).toBeUndefined();
    expect(castImportCell("03/04/2024", { type: "date" })).toBeUndefined();
    expect(castImportCell("03/04/2024", { type: "date", dateOrder: null })).toBeUndefined();
    expect(castImportCell("03/04/2024", { type: "date", dateOrder: "dmy" })).toBe("2024-04-03");
    expect(castImportCell("3/4/2024", { type: "date", dateOrder: "mdy" })).toBe("2024-03-04");
    expect(castImportCell("31/12/2024", { type: "date", dateOrder: "mdy" })).toBeUndefined();
  });
});

describe("numberLosesPrecision", () => {
  it("is true only for numbers a stored number would change", () => {
    for (const exact of ["0", "-0", "1.50", "0.1", "19.99", "1e21", "2.5E-3", "007"]) {
      expect(numberLosesPrecision(exact), exact).toBe(false);
    }
    for (const lossy of [
      "12345678901234567890",
      "0.30000000000000001",
      "9007199254740993",
      "1e-400",
    ]) {
      expect(numberLosesPrecision(lossy), lossy).toBe(true);
      expect(castImportCell(lossy, { type: "number" }), lossy).toBeUndefined();
    }
    expect(numberLosesPrecision("abc")).toBe(false);
    expect(numberLosesPrecision("1e400")).toBe(false);
    expect(castImportCell("1.50", { type: "number" })).toBe(1.5);
  });
});

describe("slashDateOrders", () => {
  it("lists the orders a slash date is valid in", () => {
    expect(slashDateOrders("03/04/2024")).toEqual(["dmy", "mdy"]);
    expect(slashDateOrders("31/12/2024")).toEqual(["dmy"]);
    expect(slashDateOrders("12/31/2024")).toEqual(["mdy"]);
    expect(slashDateOrders("29/02/2023")).toEqual([]);
    expect(slashDateOrders("2024-01-01")).toEqual([]);
  });
});
