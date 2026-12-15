import { deflateRawSync } from "node:zlib";
import * as XLSX from "xlsx";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN } from "../test/http.js";
import { codes, fixture, uploadHelpers } from "../test/uploads.js";
import { SHEET_READ_ROWS } from "./excel.js";
import { ZIP_MAX_EXPANDED_BYTES } from "./sniff.js";

// Excel upload (V-DATA-03-1 upload part, V-SEC-08-1 files): .xlsx and .xls preview their first
// worksheet with the others listed; formula cells give their stored values; workbooks with
// macros, content that is not the named container, and ZIPs that expand too far are rejected.

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  uploadLimit: { burst: 1000, perSecond: 1000 },
});
const { workspace, upload, preview, rejection, storedFor } = uploadHelpers(app, db);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const sheet = (name: string) => ({ before: [{ field: "sheet", content: name }] });

/** A ZIP of deflated entries; `statedSize` overrides an entry's expanded size in its headers. */
function zip(entries: { name: string; data: Buffer; statedSize?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const compressed = deflateRawSync(entry.data);
    const size = entry.statedSize ?? entry.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe("Excel workbooks", () => {
  it("previews the first worksheet of an .xlsx, lists every sheet, and uses stored formula values", async () => {
    const { session, workspaceId } = await workspace("xlsx");
    const result = await preview(session, workspaceId, "book.xlsx");
    expect(result).toMatchObject({
      fileType: "xlsx",
      sheets: ["Sales", "Notes"],
      sheet: "Sales",
      rowCount: 3,
      status: "succeeded",
    });
    // The preview says where the formula values come from.
    expect(result.issues).toEqual([
      {
        code: "formula_values",
        severity: "note",
        column: "sum",
        message:
          '3 values in "sum" come from formulas. The import uses the values the workbook last saved and does not recalculate them, so if the workbook was changed without recalculating, they may be out of date.',
      },
    ]);
    expect(result.columns).toEqual([
      { name: "date", type: "date" },
      { name: "region", type: "string" },
      { name: "units", type: "number" },
      { name: "total", type: "number" },
      { name: "paid", type: "boolean" },
      { name: "sum", type: "number" },
    ]);
    // `sum` in row 1 is =C2+D2, which would be 3; the workbook stored 99, and that is what counts.
    expect(result.rows).toEqual([
      ["2024-01-15", "North", "1", "2", "true", "99"],
      ["2024-01-16", "South", "4", "5", "false", "9"],
      ["2024-01-17", "East", "7", "8", "true", "15"],
    ]);
  });

  it("reads the worksheet the upload names, and rejects a name the workbook does not have", async () => {
    const { session, workspaceId } = await workspace("xlsx-sheet");
    const notes = await preview(session, workspaceId, "book.xlsx", undefined, sheet("Notes"));
    expect(notes).toMatchObject({ sheets: ["Sales", "Notes"], sheet: "Notes", rowCount: 2 });
    expect(notes.rows).toEqual([
      ["Budget", "Ada"],
      ["Hiring", "Grace"],
    ]);
    const missing = await rejection(session, workspaceId, "book.xlsx", undefined, sheet("Q3"));
    expect(codes(missing.report.issues)).toEqual(["sheet_not_found"]);
    const tooLong = await upload(
      session,
      workspaceId,
      "book.xlsx",
      fixture("book.xlsx"),
      sheet("x".repeat(32)),
    );
    expect(tooLong.statusCode).toBe(400);
  });

  it("reads an Excel 97–2003 .xls workbook", async () => {
    const { session, workspaceId } = await workspace("xls");
    const result = await preview(session, workspaceId, "old.xls");
    expect(result).toMatchObject({ fileType: "xls", sheets: ["Scores"], sheet: "Scores" });
    expect(result.columns).toEqual([
      { name: "name", type: "string" },
      { name: "score", type: "number" },
    ]);
    expect(result.rows).toEqual([
      ["Ada", "91"],
      ["Linus", "79"],
    ]);
  });

  it("keeps date-times as text, skips empty rows, and ignores formatting-only columns", async () => {
    const { session, workspaceId } = await workspace("xlsx-cells");
    const worksheet = XLSX.utils.aoa_to_sheet([["when", "flag"]]);
    worksheet.A2 = { t: "n", v: 45306.5, z: "yyyy-mm-dd hh:mm" };
    worksheet.B2 = { t: "e", v: 0x2a, w: "#N/A" };
    worksheet.A4 = { t: "n", v: 45307, z: "yyyy-mm-dd hh:mm" };
    worksheet.B4 = { t: "b", v: true };
    worksheet.Z4 = { t: "z" };
    worksheet["!ref"] = "A1:Z4";
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, worksheet, "Cells");
    const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
    const result = await preview(session, workspaceId, "cells.xlsx", bytes);
    expect(result.columns.map((column) => column.name)).toEqual(["when", "flag"]);
    expect(result.rows).toEqual([
      ["2024-01-15T12:00:00", "#N/A"],
      ["2024-01-16", "true"],
    ]);
  });
});

/** An .xlsx with one worksheet "Data" built from the given rows. */
function book(rows: unknown[][], change?: (sheet: XLSX.WorkSheet) => void): Buffer {
  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  change?.(worksheet);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Data");
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

describe("formulas and sheet size", () => {
  it("notes formula cells, counting the ones without a saved value, under the final column names", async () => {
    const { session, workspaceId } = await workspace("xlsx-formulas");
    const bytes = book(
      [
        ["n", "n", "label"],
        [1, 2, "a"],
        [3, 6, "b"],
        [5, 10, "c"],
      ],
      (sheet) => {
        // The second "n" (renamed n_2) is formulas: one saved, two saved by nothing.
        sheet.B2 = { t: "n", v: 2, f: "A2*2" };
        sheet.B3 = { t: "n", f: "A3*2" } as XLSX.CellObject;
        sheet.B4 = { t: "n", f: "A4*2" } as XLSX.CellObject;
      },
    );
    const result = await preview(session, workspaceId, "formulas.xlsx", bytes);
    expect(result.rows.map((row) => row[1])).toEqual(["2", null, null]);
    expect(result.issues.find((issue) => issue.code === "formula_values")).toEqual({
      code: "formula_values",
      severity: "note",
      column: "n_2",
      message:
        '3 values in "n_2" come from formulas. The import uses the values the workbook last saved and does not recalculate them, so if the workbook was changed without recalculating, they may be out of date. 2 have no saved value and are empty.',
      rows: [2, 3],
      rowCount: 2,
    });
  });

  it("reads a sheet up to the row it can read in full, and rejects a longer one as truncated", async () => {
    const { session, workspaceId } = await workspace("xlsx-truncated");
    const rows = (count: number) => [["n"], ...Array.from({ length: count - 1 }, (_, i) => [i])];
    // Every row read: over the data-row limit, with the exact count.
    const full = await rejection(session, workspaceId, "full.xlsx", book(rows(SHEET_READ_ROWS)));
    expect(codes(full.report.issues)).toEqual(["too_many_rows"]);
    expect(full.message).toBe("The file has 50,100 data rows; the limit is 50,000.");
    // One row more cannot be read in full: rejected, never cut short.
    const cut = await rejection(session, workspaceId, "cut.xlsx", book(rows(SHEET_READ_ROWS + 1)));
    expect(codes(cut.report.issues)).toEqual(["truncated"]);
    expect(cut.message).toContain("cannot be read in full");
  });
});

describe("rejected workbooks", () => {
  it("rejects macro-enabled workbooks and macros hidden in .xlsx and .xls files", async () => {
    const { session, workspaceId } = await workspace("macros");
    const xlsm = await rejection(session, workspaceId, "macro.xlsm");
    expect(codes(xlsm.report.issues)).toEqual(["macros"]);
    expect(xlsm.message).toContain("macros");
    // The same workbook renamed: its VBA project gives it away.
    const renamed = await rejection(session, workspaceId, "macro.xlsx", fixture("macro.xlsm"));
    expect(codes(renamed.report.issues)).toEqual(["macros"]);
    // An .xls with a VBA project storage.
    const container = XLSX.CFB.read(fixture("old.xls"), { type: "buffer" });
    XLSX.CFB.utils.cfb_add(container, "/_VBA_PROJECT_CUR/VBA/dir", Buffer.from("vba"));
    const xls = Buffer.from(XLSX.CFB.write(container, { type: "buffer" }) as Buffer);
    expect(codes((await rejection(session, workspaceId, "macro.xls", xls)).report.issues)).toEqual([
      "macros",
    ]);
    expect((await storedFor(workspaceId)).pending).toEqual([]);
  });

  it("rejects content that is not the workbook its extension names", async () => {
    const { session, workspaceId } = await workspace("excel-fake");
    const cases: [string, Buffer][] = [
      ["data.xlsx", Buffer.from("a,b\n1,2\n")],
      ["data.xlsx", fixture("old.xls")],
      ["data.xls", fixture("book.xlsx")],
      ["data.xls", fixture("valid.csv")],
    ];
    for (const [name, bytes] of cases) {
      const body = await rejection(session, workspaceId, name, bytes);
      expect(codes(body.report.issues), name).toEqual(["content_mismatch"]);
    }
    const damaged = await rejection(
      session,
      workspaceId,
      "data.xlsx",
      fixture("book.xlsx").subarray(0, 2000),
    );
    expect(codes(damaged.report.issues)).toEqual(["unparseable"]);
  });

  it("rejects a ZIP that expands past the limit, or to more than its entries state", async () => {
    const { session, workspaceId } = await workspace("zip-bomb");
    const big = await rejection(
      session,
      workspaceId,
      "big.xlsx",
      zip([{ name: "xl/sheet.xml", data: Buffer.alloc(ZIP_MAX_EXPANDED_BYTES + 1) }]),
    );
    expect(codes(big.report.issues)).toEqual(["file_too_large"]);
    const lying = await rejection(
      session,
      workspaceId,
      "lying.xlsx",
      zip([{ name: "xl/sheet.xml", data: Buffer.alloc(5 * 1024 * 1024), statedSize: 1000 }]),
    );
    expect(codes(lying.report.issues)).toEqual(["unparseable"]);
  });
});
