import { castImportCell, type DatasetColumn } from "@livecolab/shared";

/**
 * The value to send for a typed cell. An emptied cell is sent as "", which the shared operation
 * schema turns into null, the one stored form of an empty cell. Boolean cells take `true` or
 * `false` (in any case), date cells `YYYY-MM-DD`.
 */
export function cellValue(
  column: DatasetColumn,
  draft: string,
): { value: unknown } | { error: string } {
  if (column.type === "string") return { value: draft };
  const text = draft.trim();
  if (text === "") return { value: "" };
  if (column.type === "number") {
    const number = Number(text);
    return Number.isFinite(number) ? { value: number } : { error: "Enter a number." };
  }
  if (column.type === "boolean") {
    const value = castImportCell(text, { type: "boolean" });
    return value === undefined ? { error: "Enter true or false." } : { value };
  }
  if (column.type === "date") {
    const value = castImportCell(text, { type: "date" });
    return value === undefined ? { error: "Enter a date as YYYY-MM-DD." } : { value };
  }
  return { value: draft };
}
