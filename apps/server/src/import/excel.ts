import { MAX_DATASET_ROWS } from "@livecolab/shared";
import * as XLSX from "xlsx";
import { inspectZip, isOle, isZip } from "./sniff.js";
import { errorIssue, type Checked, type Rejected, type ParsedTable } from "./table.js";

// Excel files (ARCHITECTURE.md section 11.1, step 2; D6): `.xlsx` (a ZIP) and `.xls` (an OLE
// compound file), read with SheetJS. The first worksheet is read unless the upload names another;
// the response lists them all for the sheet picker. Only stored cell values are read: formulas are
// never evaluated (SheetJS does not calculate, and formulas are not even loaded). Workbooks with
// macros, VBA projects or Excel 4.0 macro sheets, are refused.

export type ExcelType = "xlsx" | "xls";

export interface ExcelTable {
  table: ParsedTable;
  /** Every worksheet, in workbook order (chart sheets are left out). */
  sheets: string[];
  /** The worksheet read. */
  sheet: string;
}

const MACROS_MESSAGE =
  "The workbook contains macros, which are not accepted. Save a copy without macros as .xlsx and try again.";

const macrosRejected = (): Rejected => ({
  ok: false,
  issues: [errorIssue("macros", MACROS_MESSAGE)],
});

const unreadable = (): Rejected => ({
  ok: false,
  issues: [errorIssue("unparseable", "The workbook is damaged and could not be read.")],
});

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/**
 * A cell's stored value as text. Numbers formatted as dates become `YYYY-MM-DD`, or
 * `YYYY-MM-DDTHH:MM:SS` when they have a time of day (which the import keeps as text, D38).
 * Booleans become `true`/`false`, errors their code such as `#N/A`.
 */
function cellText(cell: XLSX.CellObject | undefined, date1904: boolean): string {
  if (cell === undefined || cell.v === undefined || cell.v === null) return "";
  switch (cell.t) {
    case "s":
      return String(cell.v);
    case "b":
      return cell.v === true ? "true" : "false";
    case "e":
      return cell.w ?? "#ERROR!";
    case "d": {
      const date = cell.v instanceof Date ? cell.v : new Date(String(cell.v));
      if (Number.isNaN(date.getTime())) return "";
      const iso = date.toISOString();
      return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 19);
    }
    case "n": {
      const value = Number(cell.v);
      if (cell.z !== undefined && XLSX.SSF.is_date(cell.z)) {
        const parts = XLSX.SSF.parse_date_code(value, { date1904 });
        if (parts !== null && parts !== undefined) {
          const day = `${pad(parts.y, 4)}-${pad(parts.m)}-${pad(parts.d)}`;
          return parts.H === 0 && parts.M === 0 && parts.S === 0
            ? day
            : `${day}T${pad(parts.H)}:${pad(parts.M)}:${pad(parts.S)}`;
        }
      }
      return String(value);
    }
    default:
      return "";
  }
}

/**
 * The worksheet as a table: its first non-empty row is the header, empty rows are skipped, and
 * columns end at the last one holding a value (formatting alone does not widen the table).
 */
function sheetTable(sheet: XLSX.WorkSheet, date1904: boolean): ParsedTable {
  const ref = sheet["!ref"];
  if (ref === undefined) return { header: [], rows: [] };
  const range = XLSX.utils.decode_range(ref);
  const data = sheet["!data"] ?? [];
  const rows: string[][] = [];
  let width = 0;
  for (let r = range.s.r; r <= range.e.r; r += 1) {
    const row = data[r] ?? [];
    const texts: string[] = [];
    for (let c = range.s.c; c <= range.e.c; c += 1) texts.push(cellText(row[c], date1904));
    const last = texts.findLastIndex((text) => text.trim() !== "");
    if (last < 0) continue;
    width = Math.max(width, last + 1);
    rows.push(texts);
  }
  const [header = [], ...body] = rows.map((texts) => texts.slice(0, width));
  return { header, rows: body };
}

/**
 * Reads an Excel workbook's bytes: the content must be the container its extension names, it
 * must have no macros, and the named (or first) worksheet becomes the table. At most
 * `MAX_DATASET_ROWS` + 2 rows are read per sheet, enough to tell that a sheet is over the limit.
 */
export function readExcel(
  bytes: Buffer,
  type: ExcelType,
  sheetName: string | undefined,
): Checked<ExcelTable> {
  if (type === "xlsx" ? !isZip(bytes) : !isOle(bytes)) {
    return {
      ok: false,
      issues: [
        errorIssue(
          "content_mismatch",
          type === "xlsx"
            ? "The file is not an Excel workbook (.xlsx), or it is password protected."
            : "The file is not an Excel 97–2003 workbook (.xls), or it is password protected.",
        ),
      ],
    };
  }
  if (type === "xlsx") {
    const entries = inspectZip(bytes);
    if (!entries.ok) return entries;
    if (entries.value.some((name) => /(^|\/)vbaProject\.bin$|^xl\/macrosheets\//i.test(name))) {
      return macrosRejected();
    }
  } else {
    let paths: string[];
    try {
      paths = XLSX.CFB.read(bytes, { type: "buffer" }).FullPaths;
    } catch {
      return unreadable();
    }
    if (paths.some((path) => /\/(_VBA_PROJECT_CUR|VBA)\//i.test(path))) return macrosRejected();
  }

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(bytes, {
      type: "buffer",
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellNF: true,
      cellDates: false,
      bookVBA: true,
      sheetRows: MAX_DATASET_ROWS + 2,
    });
  } catch {
    return unreadable();
  }
  // SheetJS marks chart, macro, and dialog sheets; its types only name some of them.
  const sheetTypes = workbook.SheetNames.map((name) => String(workbook.Sheets[name]?.["!type"]));
  if (
    workbook.vbaraw !== undefined ||
    sheetTypes.some((sheetType) => sheetType === "macro" || sheetType === "dialog")
  ) {
    return macrosRejected();
  }
  const sheets = workbook.SheetNames.filter((_, index) => sheetTypes[index] !== "chart");
  const sheet = sheetName ?? sheets[0];
  if (sheet === undefined) {
    return {
      ok: false,
      issues: [errorIssue("empty_file", "The workbook has no worksheets with data.")],
    };
  }
  const worksheet = sheets.includes(sheet) ? workbook.Sheets[sheet] : undefined;
  if (worksheet === undefined) {
    return {
      ok: false,
      issues: [errorIssue("sheet_not_found", `The workbook has no worksheet named “${sheet}”.`)],
    };
  }
  const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
  return { ok: true, value: { table: sheetTable(worksheet, date1904), sheets, sheet } };
}
