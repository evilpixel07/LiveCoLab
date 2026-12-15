import Papa from "papaparse";
import { errorIssue, rowIssue, type Checked, type ParsedTable } from "./table.js";

// CSV files (ARCHITECTURE.md section 11.1, step 2): UTF-8 text, with or without a byte order
// mark, comma, semicolon, or tab delimited, the first row being the header.

/**
 * Reads a CSV file's bytes into a header and data rows. The content must be UTF-8 text: a NUL
 * byte or an invalid UTF-8 sequence means the file is not a CSV file, whatever its extension.
 * Blank lines are skipped. A quote that is never closed makes the file unparseable.
 */
export function readCsv(bytes: Buffer): Checked<ParsedTable> {
  if (bytes.length === 0) {
    return { ok: false, issues: [errorIssue("empty_file", "The file is empty.")] };
  }
  let text: string;
  try {
    if (bytes.includes(0)) throw new TypeError("NUL byte");
    // `fatal` rejects invalid UTF-8; the byte order mark, if any, is dropped.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      issues: [
        errorIssue(
          "content_mismatch",
          "The file is not UTF-8 text, so it is not a CSV file. Save it as CSV (UTF-8) and try again.",
        ),
      ],
    };
  }
  if (text.trim() === "") {
    return { ok: false, issues: [errorIssue("empty_file", "The file is empty.")] };
  }
  const parsed = Papa.parse<string[]>(text, {
    header: false,
    delimitersToGuess: [",", ";", "\t"],
    skipEmptyLines: "greedy",
  });
  const quoteErrors = parsed.errors.filter((error) => error.type === "Quotes");
  if (quoteErrors.length > 0) {
    // Papa Parse counts rows from 0 at the header, so its row index is the data row number.
    const rows = quoteErrors.flatMap((error) =>
      error.row === undefined || error.row < 1 ? [] : [error.row],
    );
    return {
      ok: false,
      issues: [
        rowIssue(
          {
            code: "unparseable",
            severity: "error",
            message:
              "The file could not be read: a quoted value is never closed or has text after its closing quote.",
          },
          rows,
        ),
      ],
    };
  }
  const [header, ...rows] = parsed.data;
  if (header === undefined) {
    return { ok: false, issues: [errorIssue("empty_file", "The file is empty.")] };
  }
  return { ok: true, value: { header, rows } };
}
