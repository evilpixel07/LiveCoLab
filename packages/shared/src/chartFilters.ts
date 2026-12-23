import type { FilterCondition } from "./chartConfig.js";
import type { DatasetColumn } from "./realtime.js";
import { checkPipeline, matchesFilter, type TableCell } from "./transform.js";

// Applying a chart's filters (EXP-03), the same way in the page and, for viewers of a share link,
// on the server, which never sends them the rows that shared filters hide.

/** Why a filter cannot apply to the columns there are now, or null: its column may be gone. */
export function filterProblem(
  columns: readonly DatasetColumn[],
  condition: FilterCondition,
): string | null {
  if (!columns.some((column) => column.id === condition.columnId)) {
    return "Not applied: its column is no longer in the data.";
  }
  const check = checkPipeline(columns, [{ type: "filter", id: condition.columnId, condition }]);
  return check.ok ? null : `Not applied: ${check.error.message}`;
}

/** The rows every filter lets through. A filter that cannot apply hides nothing. */
export function filterRows<Row extends { data: Readonly<Record<string, TableCell>> }>(
  { columns, rows }: { columns: readonly DatasetColumn[]; rows: readonly Row[] },
  conditions: readonly FilterCondition[],
): readonly Row[] {
  const working = conditions.filter((condition) => filterProblem(columns, condition) === null);
  if (working.length === 0) return rows;
  return rows.filter((row) =>
    working.every((condition) => matchesFilter(row.data[condition.columnId] ?? null, condition)),
  );
}
