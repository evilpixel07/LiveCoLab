import { describe, expect, it } from "vitest";
import { cellValueSchema, opSubmitPayloadSchema } from "./operations.js";

describe("cell values", () => {
  it("parses an empty string as null, the only empty-cell value", () => {
    expect(cellValueSchema.parse("")).toBeNull();
    expect(cellValueSchema.parse(null)).toBeNull();
    expect(cellValueSchema.parse(" ")).toBe(" ");
    expect(cellValueSchema.parse("Jan")).toBe("Jan");
    expect(cellValueSchema.parse(0)).toBe(0);
  });

  it("stores null for an empty string in a setCell operation", () => {
    const op = opSubmitPayloadSchema.parse({
      opId: "6f1d3c1e-5b7a-4c2e-9f3a-1d2b3c4d5e6f",
      chartId: "0d6a1f9e-8b4c-4f3a-a2b1-c3d4e5f60718",
      scope: "dataset",
      baseRevision: 1,
      kind: "setCell",
      target: {
        datasetId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
        rowId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
        columnId: "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f",
      },
      value: "",
    });
    expect(op.value).toBeNull();
  });
});
