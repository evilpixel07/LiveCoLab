import {
  CELL_TEXT_MAX_LENGTH,
  IMPORT_ISSUE_MAX_ROWS,
  IMPORT_ISSUE_MAX_VALUES,
  IMPORT_ISSUE_VALUE_MAX_LENGTH,
  MAX_DATASET_COLUMNS,
  isSavable,
  MAX_DATASET_ROWS,
  MAX_IMPORT_CELLS,
  castImportCell,
  numberLosesPrecision,
  slashDateOrders,
  type DateOrder,
  type ImportColumnType,
  type ImportIssue,
  type PreviewColumn,
} from "@livecolab/shared";

// Checks a table read from a file (ARCHITECTURE.md section 11.1, steps 3 and 4, as changed by
// the owner in D38): the limits, the header names, and the row lengths; then suggests each
// column's type and checks the suggestion against every row. Nothing is cast or emptied here:
// values that a type would leave empty, and extra values a row would lose, are listed in issues
// the confirm must acknowledge. File parsers turn their files into a `ParsedTable`; everything
// after that is the same for every format.

/** A file's table as read: the header row and the data rows, every cell as text. */
export interface ParsedTable {
  header: string[];
  rows: string[][];
  /**
   * Issues the parser found on the way (such as JSON values kept as text), kept with the rest.
   * Given the final column names, after empty and repeated headers are renamed.
   */
  issues?: (names: readonly string[]) => ImportIssue[];
}

/** A cell as kept for the confirm: its trimmed text, or null when empty. */
export type RawCell = string | null;

/**
 * A table that passed every fatal check: the columns with their suggested types, exactly one
 * raw cell per column in each row, and the warnings and notes.
 */
export interface CheckedTable {
  columns: PreviewColumn[];
  cells: RawCell[][];
  issues: ImportIssue[];
}

export interface Rejected {
  ok: false;
  issues: ImportIssue[];
}

export type Checked<T> = { ok: true; value: T } | Rejected;

/** Non-empty values per column that type inference looks at (ARCHITECTURE.md section 11.1). */
const INFER_SAMPLE_SIZE = 1000;

/** Share of sampled values that must fit a type for it to be suggested (owner-approved, D38). */
const INFER_MIN_SHARE = 0.9;

// "007" or "-01": codes with leading zeros, which inference leaves as text.
const LEADING_ZERO_PATTERN = /^[+-]?0\d/;

const numberFormat = new Intl.NumberFormat("en-US");
const count = (value: number) => numberFormat.format(value);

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

/** Up to `IMPORT_ISSUE_MAX_VALUES` distinct values, each cut to a readable length. */
function examples(values: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const value of values) {
    found.add(
      value.length > IMPORT_ISSUE_VALUE_MAX_LENGTH
        ? `${value.slice(0, IMPORT_ISSUE_VALUE_MAX_LENGTH - 1)}…`
        : value,
    );
    if (found.size === IMPORT_ISSUE_MAX_VALUES) break;
  }
  return [...found];
}

/** Whether a value could be a date: `YYYY-MM-DD`, or a slash date in at least one order. */
function couldBeDate(text: string): boolean {
  return castImportCell(text, { type: "date" }) !== undefined || slashDateOrders(text).length > 0;
}

/**
 * The type suggested for a column, from its first `INFER_SAMPLE_SIZE` non-empty values: number,
 * boolean, or date when at least `INFER_MIN_SHARE` of them are one of these, otherwise string.
 * Numbers with leading zeros ("007") count as text, so codes keep their zeros.
 */
export function inferColumnType(cells: readonly RawCell[]): ImportColumnType {
  const counts = { number: 0, boolean: 0, date: 0 };
  let sampled = 0;
  for (const cell of cells) {
    if (cell === null) continue;
    if (
      castImportCell(cell, { type: "number" }) !== undefined &&
      !LEADING_ZERO_PATTERN.test(cell)
    ) {
      counts.number += 1;
    } else if (castImportCell(cell, { type: "boolean" }) !== undefined) {
      counts.boolean += 1;
    } else if (couldBeDate(cell)) {
      counts.date += 1;
    }
    sampled += 1;
    if (sampled === INFER_SAMPLE_SIZE) break;
  }
  if (sampled === 0) return "string";
  const [best, found] = Object.entries(counts).reduce((a, b) => (b[1] > a[1] ? b : a));
  return found / sampled >= INFER_MIN_SHARE ? (best as ImportColumnType) : "string";
}

/**
 * For a date column, the slash-date order its values settle, from every row: the order more of
 * its slash dates are valid in; null when both fit equally (the editor chooses); undefined when
 * the column has no slash dates.
 */
export function suggestDateOrder(cells: readonly RawCell[]): DateOrder | null | undefined {
  const valid = { dmy: 0, mdy: 0 };
  let slashDates = 0;
  for (const cell of cells) {
    if (cell === null || !cell.includes("/")) continue;
    const orders = slashDateOrders(cell);
    if (orders.length === 0) continue;
    slashDates += 1;
    for (const order of orders) valid[order] += 1;
  }
  if (slashDates === 0) return undefined;
  if (valid.dmy === valid.mdy) return null;
  return valid.dmy > valid.mdy ? "dmy" : "mdy";
}

const TYPE_NOUNS: Record<Exclude<ImportColumnType, "string">, string> = {
  number: "numbers",
  boolean: "true or false",
  date: "dates",
};

const ORDER_NAMES: Record<DateOrder, string> = {
  dmy: "day/month/year",
  mdy: "month/day/year",
};

/**
 * Checks every row against each column's type. Values that do not fit are listed in one
 * `type_mismatch` warning per column that needs confirmation, because importing with that type
 * would leave them empty. In a number column, numbers a stored number cannot keep exactly get
 * their own `number_precision` warning: they are never rounded (D39). A date column without a chosen order counts a slash date as fitting
 * when it is valid in either order. Columns with slash dates get a `date_order` note. The confirm
 * checks again with the types and orders the editor chose (`stage: "confirm"`), so its note says
 * how the dates were read rather than inviting a change.
 */
export function validateColumns(
  columns: readonly PreviewColumn[],
  cells: readonly RawCell[][],
  stage: "preview" | "confirm" = "preview",
): ImportIssue[] {
  const issues: ImportIssue[] = [];
  columns.forEach((column, index) => {
    if (column.type === "string") return;
    const rows: number[] = [];
    const values: string[] = [];
    const preciseRows: number[] = [];
    const preciseValues: string[] = [];
    cells.forEach((row, rowIndex) => {
      const cell = row[index] ?? null;
      if (cell === null) return;
      const fits =
        column.type === "date" && column.dateOrder === null
          ? couldBeDate(cell)
          : castImportCell(cell, column) !== undefined;
      if (fits) return;
      const [listRows, listValues] =
        column.type === "number" && numberLosesPrecision(cell)
          ? [preciseRows, preciseValues]
          : [rows, values];
      listRows.push(rowIndex + 1);
      if (listValues.length < IMPORT_ISSUE_MAX_ROWS) listValues.push(cell);
    });
    if (preciseRows.length > 0) {
      const one = preciseRows.length === 1;
      issues.push(
        rowIssue(
          {
            code: "number_precision",
            severity: "warning",
            column: column.name,
            message: `${one ? "1 value" : `${count(preciseRows.length)} values`} in "${column.name}" ${one ? "has" : "have"} more digits than a number can hold exactly. Numbers are never rounded, so importing "${column.name}" as numbers leaves ${one ? "it" : "them"} empty; choose text to keep every digit, or confirm.`,
            values: examples(preciseValues),
            requiresConfirmation: true,
          },
          preciseRows,
        ),
      );
    }
    if (rows.length > 0) {
      const one = rows.length === 1;
      issues.push(
        rowIssue(
          {
            code: "type_mismatch",
            severity: "warning",
            column: column.name,
            message: `${one ? "1 value" : `${count(rows.length)} values`} in "${column.name}" ${one ? "is" : "are"} not ${TYPE_NOUNS[column.type]}. Importing it as ${TYPE_NOUNS[column.type]} leaves ${one ? "it" : "them"} empty, so confirm first or choose another type.`,
            values: examples(values),
            requiresConfirmation: true,
          },
          rows,
        ),
      );
    }
    if (column.type === "date" && column.dateOrder !== undefined) {
      issues.push({
        code: "date_order",
        severity: "note",
        column: column.name,
        message:
          stage === "confirm" && column.dateOrder !== null
            ? `Slash dates in "${column.name}" were read as ${ORDER_NAMES[column.dateOrder]}.`
            : column.dateOrder === null
              ? `Dates in "${column.name}" such as 03/04/2024 could be day/month/year or month/day/year. Choose which.`
              : `Slash dates in "${column.name}" were read as ${ORDER_NAMES[column.dateOrder]}, the order they fit. You can change it.`,
      });
    }
  });
  return issues;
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

/** The fatal checks; every one that fails is reported, not just the first. */
function fatalIssues({ header, rows }: ParsedTable): ImportIssue[] {
  if (header.length === 0) return [errorIssue("empty_file", "The file has no columns of data.")];
  // First and alone: the other messages quote the file's text, and a report is stored.
  const unsavable = [header, ...rows].findIndex((row) => !row.every(isSavable));
  if (unsavable !== -1) {
    const where = unsavable === 0 ? "The header" : `Row ${count(unsavable)}`;
    return [errorIssue("unparseable", `${where} has a character we can’t save.`)];
  }
  const errors: ImportIssue[] = [];
  if (rows.length === 0) {
    errors.push(errorIssue("no_rows", "The file has a header row but no data rows."));
  }
  if (rows.length > MAX_DATASET_ROWS) {
    errors.push(
      errorIssue(
        "too_many_rows",
        `The file has ${count(rows.length)} data rows; the limit is ${count(MAX_DATASET_ROWS)}.`,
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
  const cells = rows.length * header.length;
  if (cells > MAX_IMPORT_CELLS) {
    errors.push(
      errorIssue(
        "too_many_cells",
        `The file has ${count(cells)} cells (${count(rows.length)} rows × ${header.length} columns); the limit is ${count(MAX_IMPORT_CELLS)}.`,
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
        `The header of column ${longHeaders.join(", ")} is longer than ${count(CELL_TEXT_MAX_LENGTH)} characters.`,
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
    const one = affected.length === 1;
    errors.push(
      rowIssue(
        {
          code: "cell_too_long",
          severity: "error",
          column: label,
          message: `${one ? "A value" : `${count(affected.length)} values`} in "${label}" ${one ? "is" : "are"} longer than ${count(CELL_TEXT_MAX_LENGTH)} characters.`,
        },
        affected,
      ),
    );
  }
  return errors;
}

/**
 * Runs the fatal checks (no data rows, more than `MAX_DATASET_ROWS` rows, `MAX_DATASET_COLUMNS`
 * columns, or `MAX_IMPORT_CELLS` cells, a header or cell longer than `CELL_TEXT_MAX_LENGTH`), then
 * names the columns and fits each row to the header: a short row is padded with empty cells (a
 * note), and a row with extra non-empty values keeps only the header's columns, in a warning
 * that needs confirmation. Then suggests each column's type and validates it on every row.
 */
export function checkTable(table: ParsedTable): Checked<CheckedTable> {
  const errors = fatalIssues(table);
  if (errors.length > 0) return { ok: false, issues: errors };

  const { names, issues } = nameColumns(table.header);
  issues.push(...(table.issues?.(names) ?? []));
  const width = names.length;
  const shortRows: number[] = [];
  const extraRows: number[] = [];
  const extraValues: string[] = [];
  const cells = table.rows.map((row, rowIndex) => {
    if (row.length < width) shortRows.push(rowIndex + 1);
    const extra = row.slice(width).flatMap((cell) => (cell.trim() === "" ? [] : [cell.trim()]));
    if (extra.length > 0) {
      extraRows.push(rowIndex + 1);
      if (extraValues.length < IMPORT_ISSUE_MAX_ROWS) extraValues.push(...extra);
    }
    return Array.from({ length: width }, (_, index): RawCell => {
      const text = row[index]?.trim() ?? "";
      return text === "" ? null : text;
    });
  });
  if (extraRows.length > 0) {
    const one = extraRows.length === 1;
    issues.push(
      rowIssue(
        {
          code: "extra_values",
          severity: "warning",
          message: `${one ? "1 row has" : `${count(extraRows.length)} rows have`} more values than the header has columns. Importing drops the extra values, so confirm first or fix the file.`,
          values: examples(extraValues),
          requiresConfirmation: true,
        },
        extraRows,
      ),
    );
  }
  if (shortRows.length > 0) {
    const one = shortRows.length === 1;
    issues.push(
      rowIssue(
        {
          code: "short_rows",
          severity: "note",
          message: `${one ? "1 row has" : `${count(shortRows.length)} rows have`} fewer values than the header; the missing values are empty.`,
        },
        shortRows,
      ),
    );
  }
  const columns = names.map((name, index): PreviewColumn => {
    const column = cells.map((row) => row[index] ?? null);
    const type = inferColumnType(column);
    if (type !== "date") return { name, type };
    const dateOrder = suggestDateOrder(column);
    return dateOrder === undefined ? { name, type } : { name, type, dateOrder };
  });
  return {
    ok: true,
    value: { columns, cells, issues: [...issues, ...validateColumns(columns, cells)] },
  };
}
