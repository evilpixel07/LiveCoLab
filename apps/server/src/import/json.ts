import type { ImportIssue } from "@livecolab/shared";
import { z } from "zod";
import { readUtf8Text } from "./sniff.js";
import { errorIssue, rowIssue, type Checked, type ParsedTable } from "./table.js";

// JSON files (ARCHITECTURE.md section 11.1, step 2; AC-DATA-02-1): an array of objects, or
// `{"columns": [...], "rows": [[...]]}`. Nested objects are flattened one level into
// `parent.child` columns; anything deeper, and arrays, are kept as JSON text with a warning.

const SHAPE_MESSAGE =
  'The JSON must be an array of objects, or {"columns": [...], "rows": [[...]]} with column names and rows of values.';

const columnsRowsSchema = z.strictObject({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.unknown())),
});

/**
 * A JSON number as written in the file. `JSON.parse` would turn `12345678901234567890` into
 * 12345678901234567000; the import keeps every digit instead (owner decision, D39), and the
 * column type decides later whether it can be stored as a number.
 */
class JsonNumber {
  constructor(readonly source: string) {}
}

/** Parses JSON, keeping each number's source text (`JSON.parse` source text access). */
function parseKeepingNumbers(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && context?.source !== undefined
      ? new JsonNumber(context.source)
      : value,
  );
}

// `JSON.rawJSON` (Node 21 and later) is not in TypeScript's library yet.
const { rawJSON } = JSON as JSON & { rawJSON(text: string): unknown };

/** Writes a value back as JSON text, numbers exactly as the file had them. */
function toJsonText(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof JsonNumber ? rawJSON(item.source) : item,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof JsonNumber)
  );
}

/**
 * A scalar as cell text: text as is, numbers exactly as written, booleans written out, null
 * empty. Objects and arrays become JSON text, and `nested` is set so the caller can warn.
 */
function cellText(value: unknown): { text: string; nested: boolean } {
  if (value === null || value === undefined) return { text: "", nested: false };
  if (typeof value === "string") return { text: value, nested: false };
  if (value instanceof JsonNumber) return { text: value.source, nested: false };
  if (typeof value === "boolean") return { text: String(value), nested: false };
  return { text: toJsonText(value), nested: true };
}

/** Collects the rows that had values kept as JSON text, per column position. */
class NestedValues {
  private readonly byColumn = new Map<number, number[]>();

  add(column: number, row: number): void {
    const rows = this.byColumn.get(column) ?? [];
    if (rows.at(-1) !== row) rows.push(row);
    this.byColumn.set(column, rows);
  }

  /** One warning per column; values past the header's columns are dropped, so not listed here. */
  issues(names: readonly string[]): ImportIssue[] {
    return [...this.byColumn].flatMap(([index, rows]) => {
      const column = names[index];
      if (column === undefined) return [];
      const one = rows.length === 1;
      return rowIssue(
        {
          code: "nested_json",
          severity: "warning",
          column,
          message: `${one ? "1 value" : `${rows.length} values`} in "${column}" ${one ? "is" : "are"} nested more than one level deep or ${one ? "is a list" : "are lists"}, so ${one ? "it is" : "they are"} kept as JSON text.`,
        },
        rows,
      );
    });
  }
}

/** An array of objects: one column per key path, in the order the keys first appear. */
function readRecords(records: Record<string, unknown>[]): ParsedTable {
  // Keyed by the path as JSON, so a key "a.b" and a nested a → b stay two columns (the second is
  // then renamed like any repeated header). A Map, so keys such as "__proto__" stay plain data.
  const columns = new Map<string, { name: string; index: number }>();
  const nested = new NestedValues();
  const column = (path: string[]) => {
    const key = JSON.stringify(path);
    let found = columns.get(key);
    if (found === undefined) {
      found = { name: path.join("."), index: columns.size };
      columns.set(key, found);
    }
    return found;
  };
  const cells = records.map((record, rowIndex) => {
    const row = new Map<number, string>();
    const put = (path: string[], value: unknown) => {
      const target = column(path);
      const { text, nested: isNested } = cellText(value);
      if (isNested) nested.add(target.index, rowIndex + 1);
      row.set(target.index, text);
    };
    for (const [key, value] of Object.entries(record)) {
      if (isPlainObject(value)) {
        for (const [child, childValue] of Object.entries(value)) put([key, child], childValue);
      } else {
        put([key], value);
      }
    }
    return row;
  });
  const header = [...columns.values()].map((entry) => entry.name);
  return {
    header,
    rows: cells.map((row) => header.map((_, index) => row.get(index) ?? "")),
    issues: (names) => nested.issues(names),
  };
}

/** `{columns, rows}`: the header and rows as given; object and array cells become JSON text. */
function readColumnsRows({ columns, rows }: z.infer<typeof columnsRowsSchema>): ParsedTable {
  const nested = new NestedValues();
  return {
    header: columns,
    rows: rows.map((row, rowIndex) =>
      row.map((value, index) => {
        const { text, nested: isNested } = cellText(value);
        if (isNested) nested.add(index, rowIndex + 1);
        return text;
      }),
    ),
    issues: (names) => nested.issues(names),
  };
}

/**
 * Reads a JSON file's bytes into a header and data rows. The content must be UTF-8 text holding
 * valid JSON of one of the two shapes; an empty array or no rows reads as a table without rows,
 * which the table check rejects.
 */
export function readJson(bytes: Buffer): Checked<ParsedTable> {
  const text = readUtf8Text(bytes, "JSON");
  if (!text.ok) return text;
  let data: unknown;
  try {
    data = parseKeepingNumbers(text.value);
  } catch {
    return {
      ok: false,
      issues: [errorIssue("unparseable", "The file is not valid JSON, so it could not be read.")],
    };
  }
  try {
    if (Array.isArray(data)) {
      if (!data.every(isPlainObject)) {
        return { ok: false, issues: [errorIssue("unparseable", SHAPE_MESSAGE)] };
      }
      return { ok: true, value: readRecords(data) };
    }
    const columnsRows = columnsRowsSchema.safeParse(data);
    if (!columnsRows.success) {
      return { ok: false, issues: [errorIssue("unparseable", SHAPE_MESSAGE)] };
    }
    return { ok: true, value: readColumnsRows(columnsRows.data) };
  } catch (err) {
    // Writing a value nested thousands of levels deep back as JSON text overflows the stack.
    if (!(err instanceof RangeError)) throw err;
    return {
      ok: false,
      issues: [errorIssue("unparseable", "The JSON is nested too deeply to be read.")],
    };
  }
}
