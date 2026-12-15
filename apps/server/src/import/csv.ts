import Papa from "papaparse";
import { readUtf8Text } from "./sniff.js";
import { errorIssue, rowIssue, type Checked, type ParsedTable } from "./table.js";

// CSV files (ARCHITECTURE.md section 11.1, step 2): UTF-8 text, with or without a byte order
// mark, comma, semicolon, or tab delimited, the first row being the header.

/**
 * Reads a CSV file's bytes into a header and data rows. The content must be UTF-8 text
 * (`readUtf8Text`), whatever the extension says. Blank lines are skipped. A quote that is never closed makes the file unparseable.
 */
export function readCsv(bytes: Buffer): Checked<ParsedTable> {
  const decoded = readUtf8Text(bytes, "CSV");
  if (!decoded.ok) return decoded;
  const text = decoded.value;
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
