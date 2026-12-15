import { describe, expect, it } from "vitest";
import { cellValue } from "./cellValue";

const column = (type: string) => ({ id: "c", name: "Cell", type });

describe("cellValue", () => {
  it("sends text as typed and an emptied typed cell as empty", () => {
    expect(cellValue(column("string"), " a b ")).toEqual({ value: " a b " });
    for (const type of ["number", "boolean", "date"]) {
      expect(cellValue(column(type), "  ")).toEqual({ value: "" });
    }
  });

  it("parses numbers, booleans in any case, and real YYYY-MM-DD dates", () => {
    expect(cellValue(column("number"), " 1.5 ")).toEqual({ value: 1.5 });
    expect(cellValue(column("boolean"), "TRUE")).toEqual({ value: true });
    expect(cellValue(column("boolean"), "false")).toEqual({ value: false });
    expect(cellValue(column("date"), "2024-02-29")).toEqual({ value: "2024-02-29" });
  });

  it("explains values that do not fit the column", () => {
    expect(cellValue(column("number"), "ten")).toEqual({ error: "Enter a number." });
    expect(cellValue(column("boolean"), "yes")).toEqual({ error: "Enter true or false." });
    for (const text of ["2023-02-29", "03/04/2024", "2024-3-4"]) {
      expect(cellValue(column("date"), text)).toEqual({ error: "Enter a date as YYYY-MM-DD." });
    }
  });
});
