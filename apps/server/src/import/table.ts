import {
  CELL_TEXT_MAX_LENGTH,
  IMPORT_ISSUE_MAX_ROWS,
  MAX_DATASET_COLUMNS,
  MAX_DATASET_ROWS,
  type ImportColumnType,
  type ImportIssue,
  type PreviewCell,
} from "@livecolab/shared";

// Checks a table read from a file (ARCHITECTURE.md section 11.1, steps 3 and 4): the limits,
// the header names, and each column's type, and casts every cell to that type. File parsers
// turn their files into a `ParsedTable`; everything after that is the same for every format.

/** A file's table as read: the header row and the data rows, every cell as text. */
export interface ParsedTable {
  header: string[];
  rows: string[][];
}

/** A cell before casting: its trimmed text, or null when empty. */
export type RawCell = string | null;

export interface TableColumn {
  name: string;
  type: ImportColumnType;
}

/**
 * A table that passed every fatal check: one raw cell per column in each row (kept for the
 * confirm, which may cast with other types), the same rows cast to the inferred types, and the
 * warnings and notes.
 */
export interface CheckedTable {
  columns: TableColumn[];
  cells: RawCell[][];
  rows: PreviewCell[][];
  issues: ImportIssue[];
}

export type Checked<T> = { ok: true; value: T } | { ok: false; issues: ImportIssue[] };

/** Non-empty values per column that type inference looks at (ARCHITECTURE.md section 11.1). */
const INFER_SAMPLE_SIZE = 1000;

/** Share of sampled values that must fit a type for the column to get it (PROPOSAL). */
const INFER_MIN_SHARE = 0.9;

const numberFormat = new Intl.NumberFormat("en-US");

/** Builds an issue with `rows` and `rowCount` from the 1-based data rows it affects. */
export function rowIssue(
  issue: Omit<ImportIssue, "rows" | "rowCount">,
  rows: number[],
): ImportIssue {
  return rows.length === 0
    ? issue
    : { ...issue, rows: rows.slice(0, IMPORT_ISSUE_MAX_ROWS), rowCount: rows.length };
}

export function errorIssue(code: ImportIssue["code"], message: string): ImportIssue {
  return { code, severity: "error", message };
}

// A plain decimal or scientific number; no thousands separators, no currency, no NaN or Infinity.
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// "007" or "-01": codes with leading zeros, which inference leaves as text.
const LEADING_ZERO_PATTERN = /^[+-]?0\d/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?$/i;
const DAY_FIRST_PATTERN = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function parseNumber(text: string): number | undefined {
  if (!NUMBER_PATTERN.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

function parseBoolean(text: string): boolean | undefined {
  const lower = text.toLowerCase();
  return lower === "true" ? true : lower === "false" ? false : undefined;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function isDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * Reads `YYYY-MM-DD`, an ISO 8601 date and time (`T` or a space, optional seconds, fraction, and
 * `Z` or offset), or `DD/MM/YYYY` (day first: `dayFirst` is then true, so the assumption can be
 * stated). Returns the value as an ISO 8601 string, or undefined when it is not a real date.
 */
function parseDate(text: string): { value: string; dayFirst: boolean } | undefined {
  const date = ISO_DATE_PATTERN.exec(text);
  if (date !== null) {
    const [year, month, day] = date.slice(1).map(Number) as [number, number, number];
    return isDate(year, month, day) ? { value: text, dayFirst: false } : undefined;
  }
  const dateTime = ISO_DATE_TIME_PATTERN.exec(text);
  if (dateTime !== null) {
    const [year, month, day, hour, minute, second] = dateTime
      .slice(1, 7)
      .map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
    if (!isDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return undefined;
    const fraction = dateTime[7] ?? "";
    const zone = (dateTime[8] ?? "").toUpperCase();
    return {
      value: `${text.slice(0, 10)}T${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}${zone}`,
      dayFirst: false,
    };
  }
  const dayFirst = DAY_FIRST_PATTERN.exec(text);
  if (dayFirst !== null) {
    const [day, month, year] = dayFirst.slice(1).map(Number) as [number, number, number];
    return isDate(year, month, day)
      ? { value: `${year}-${pad(month)}-${pad(day)}`, dayFirst: true }
      : undefined;
  }
  return undefined;
}

/**
 * The column's type from its first `INFER_SAMPLE_SIZE` non-empty values: number, boolean, or
 * date when at least `INFER_MIN_SHARE` of them are one of these, otherwise string. Numbers with
 * leading zeros ("007") count as text, so codes keep their zeros.
 */
export function inferColumnType(cells: readonly RawCell[]): ImportColumnType {
  const counts = { number: 0, boolean: 0, date: 0 };
  let sampled = 0;
  for (const cell of cells) {
    if (cell === null) continue;
    if (parseNumber(cell) !== undefined && !LEADING_ZERO_PATTERN.test(cell)) counts.number += 1;
    else if (parseBoolean(cell) !== undefined) counts.boolean += 1;
    else if (parseDate(cell) !== undefined) counts.date += 1;
    sampled += 1;
    if (sampled === INFER_SAMPLE_SIZE) break;
  }
  if (sampled === 0) return "string";
  const [best, count] = Object.entries(counts).reduce((a, b) => (b[1] > a[1] ? b : a));
  return count / sampled >= INFER_MIN_SHARE ? (best as ImportColumnType) : "string";
}

const TYPE_NOUNS: Record<Exclude<ImportColumnType, "string">, string> = {
  number: "numbers",
  boolean: "true or false",
  date: "dates",
};

/**
 * Casts every cell to its column's type. A cell that does not fit becomes null and is listed in
 * a `type_mismatch` warning; day-first dates add a `date_day_first` note. Confirming an upload
 * casts the same way, with the types the editor chose.
 */
export function castCells(
  columns: readonly TableColumn[],
  cells: readonly RawCell[][],
): { rows: PreviewCell[][]; issues: ImportIssue[] } {
  const mismatches = columns.map((): number[] => []);
  const dayFirst = columns.map(() => false);
  const rows = cells.map((row, rowIndex) =>
    row.map((cell, columnIndex): PreviewCell => {
      const type = columns[columnIndex]?.type ?? "string";
      if (cell === null || type === "string") return cell;
      if (type === "date") {
        const date = parseDate(cell);
        if (date?.dayFirst === true) dayFirst[columnIndex] = true;
        if (date !== undefined) return date.value;
      } else {
        const value = type === "number" ? parseNumber(cell) : parseBoolean(cell);
        if (value !== undefined) return value;
      }
      mismatches[columnIndex]?.push(rowIndex + 1);
      return null;
    }),
  );
  const issues: ImportIssue[] = [];
  columns.forEach((column, index) => {
    const rowNumbers = mismatches[index] ?? [];
    if (rowNumbers.length > 0 && column.type !== "string") {
      const count = rowNumbers.length;
      issues.push(
        rowIssue(
          {
            code: "type_mismatch",
            severity: "warning",
            column: column.name,
            message: `${numberFormat.format(count)} ${count === 1 ? "value" : "values"} in "${column.name}" ${count === 1 ? "is" : "are"} not ${TYPE_NOUNS[column.type]} and ${count === 1 ? "was" : "were"} left empty.`,
          },
          rowNumbers,
        ),
      );
    }
    if (dayFirst[index] === true) {
      issues.push({
        code: "date_day_first",
        severity: "note",
        column: column.name,
        message: `Dates in "${column.name}" written like 31/12/2024 were read as day/month/year.`,
      });
    }
  });
  return { rows, issues };
}

/** Names empty headers `column_<n>` and repeated ones `<name>_2`, `<name>_3`, with warnings. */
function nameColumns(header: readonly string[]): { names: string[]; issues: ImportIssue[] } {
  const used = new Set<string>();
  const issues: ImportIssue[] = [];
  const names = header.map((raw, index) => {
    const trimmed = raw.trim();
    const base = trimmed === "" ? `column_${index + 1}` : trimmed;
    let name = base;
    for (let suffix = 2; used.has(name); suffix += 1) name = `${base}_${suffix}`;
    used.add(name);
    if (trimmed === "") {
      issues.push({
        code: "header_renamed",
        severity: "warning",
        column: name,
        message: `Column ${index + 1} has no header, so it was named "${name}".`,
      });
    } else if (name !== trimmed) {
      issues.push({
        code: "header_renamed",
        severity: "warning",
        column: name,
        message: `Column ${index + 1} repeats the header "${trimmed}", so it was renamed "${name}".`,
      });
    }
    return name;
  });
  return { names, issues };
}

/**
 * Runs the fatal checks (no data rows, more than `MAX_DATASET_ROWS` rows or
 * `MAX_DATASET_COLUMNS` columns, a header or cell longer than `CELL_TEXT_MAX_LENGTH`), then
 * names the columns, evens out row lengths, infers types, and casts. Every fatal problem found is
 * reported, not just the first.
 */
export function checkTable({ header, rows }: ParsedTable): Checked<CheckedTable> {
  const errors: ImportIssue[] = [];
  if (rows.length === 0) {
    errors.push(errorIssue("no_rows", "The file has a header row but no data rows."));
  }
  if (rows.length > MAX_DATASET_ROWS) {
    errors.push(
      errorIssue(
        "too_many_rows",
        `The file has ${numberFormat.format(rows.length)} data rows; the limit is ${numberFormat.format(MAX_DATASET_ROWS)}.`,
      ),
    );
  }
  if (header.length > MAX_DATASET_COLUMNS) {
    errors.push(
      errorIssue(
        "too_many_columns",
        `The file has ${header.length} columns; the limit is ${MAX_DATASET_COLUMNS}.`,
      ),
    );
  }
  const longHeaders = header.flatMap((cell, index) =>
    cell.trim().length > CELL_TEXT_MAX_LENGTH ? [index + 1] : [],
  );
  if (longHeaders.length > 0) {
    errors.push(
      errorIssue(
        "cell_too_long",
        `The header of column ${longHeaders.join(", ")} is longer than ${numberFormat.format(CELL_TEXT_MAX_LENGTH)} characters.`,
      ),
    );
  }
  const longCells = new Map<number, number[]>();
  rows.forEach((row, rowIndex) => {
    row.forEach((cell, columnIndex) => {
      if (cell.length > CELL_TEXT_MAX_LENGTH && cell.trim().length > CELL_TEXT_MAX_LENGTH) {
        const affected = longCells.get(columnIndex) ?? [];
        affected.push(rowIndex + 1);
        longCells.set(columnIndex, affected);
      }
    });
  });
  for (const [columnIndex, affected] of [...longCells].sort((a, b) => a[0] - b[0])) {
    const label = header[columnIndex]?.trim() || `column ${columnIndex + 1}`;
    errors.push(
      rowIssue(
        {
          code: "cell_too_long",
          severity: "error",
          column: label,
          message: `${affected.length === 1 ? "A value" : `${numberFormat.format(affected.length)} values`} in "${label}" ${affected.length === 1 ? "is" : "are"} longer than ${numberFormat.format(CELL_TEXT_MAX_LENGTH)} characters.`,
        },
        affected,
      ),
    );
  }
  if (errors.length > 0) return { ok: false, issues: errors };

  const { names, issues } = nameColumns(header);
  const width = names.length;
  const unevenRows: number[] = [];
  const cells = rows.map((row, rowIndex) => {
    if (row.length !== width) unevenRows.push(rowIndex + 1);
    return Array.from({ length: width }, (_, index): RawCell => {
      const text = row[index]?.trim() ?? "";
      return text === "" ? null : text;
    });
  });
  if (unevenRows.length > 0) {
    const count = unevenRows.length;
    issues.push(
      rowIssue(
        {
          code: "row_length",
          severity: "warning",
          message: `${numberFormat.format(count)} ${count === 1 ? "row has" : "rows have"} a different number of values than the header; missing values were left empty and extra values were dropped.`,
        },
        unevenRows,
      ),
    );
  }
  const columns = names.map((name, index) => ({
    name,
    type: inferColumnType(cells.map((row) => row[index] ?? null)),
  }));
  const cast = castCells(columns, cells);
  return {
    ok: true,
    value: { columns, cells, rows: cast.rows, issues: [...issues, ...cast.issues] },
  };
}
