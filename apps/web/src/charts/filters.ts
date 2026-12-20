import {
  MAX_SHARED_FILTERS,
  checkPipeline,
  compareCells,
  matchesFilter,
  type CellValue,
  type DatasetColumn,
  type FilterCondition,
} from "@livecolab/shared";
import type { ChartData } from "../render/common";

// The chart's filters (EXP-03): the shared ones everyone sees (`filters.shared`), and one
// viewer's own, kept in their page as "My view". Both apply after the dataset's steps, all
// together, so a viewer's own filters only ever narrow what the shared ones leave.

const NO_FILTERS: readonly FilterCondition[] = [];

/** The shared filters in a chart's config; the server has already checked their form. */
export function sharedFilters(config: Readonly<Record<string, unknown>>) {
  const { filters } = config as { filters?: { shared?: readonly FilterCondition[] } };
  return filters?.shared ?? NO_FILTERS;
}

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
export function filterRows(
  { columns, rows }: ChartData,
  conditions: readonly FilterCondition[],
): ChartData["rows"] {
  const working = conditions.filter((condition) => filterProblem(columns, condition) === null);
  if (working.length === 0) return rows;
  return rows.filter((row) =>
    working.every((condition) => matchesFilter(row.data[condition.columnId] ?? null, condition)),
  );
}

type Bound = string | number;

/** The distinct numbers or dates of a column, in order: the stops of its range slider. */
export function rangeStops(rows: ChartData["rows"], column: DatasetColumn): Bound[] {
  const stops = new Set<Bound>();
  for (const { data } of rows) {
    const value = data[column.id];
    if (typeof value === (column.type === "number" ? "number" : "string")) {
      stops.add(value as Bound);
    }
  }
  return [...stops].sort(compareCells);
}

/** The bounds a condition sets; null for one that is not a range. An open end is null. */
function boundsOf(condition: FilterCondition): [Bound | null, Bound | null] | null {
  if (condition.op === "gte") return [condition.value, null];
  if (condition.op === "lte") return [null, condition.value];
  if (condition.op !== "between") return null;
  const [a, b] = condition.value;
  return compareCells(a, b) <= 0 ? [a, b] : [b, a];
}

/** Where a range filter's thumbs stand among the stops; at the ends without one. */
export function rangeThumbs(
  stops: readonly Bound[],
  condition: FilterCondition | undefined,
): [low: number, high: number] {
  const last = Math.max(0, stops.length - 1);
  const [from, to] = (condition === undefined ? null : boundsOf(condition)) ?? [null, null];
  const low = from === null ? 0 : stops.findIndex((stop) => compareCells(stop, from) >= 0);
  const high = to === null ? last : stops.findLastIndex((stop) => compareCells(stop, to) <= 0);
  // A bound beyond every value stands at the nearest end.
  const start = low === -1 ? last : low;
  return [start, Math.max(start, high)];
}

/**
 * The filter for a slider's thumbs, or null when both are at the ends. An end that was not moved
 * stays open, so values added beyond it later still show.
 */
export function rangeCondition(
  columnId: string,
  stops: readonly Bound[],
  [low, high]: readonly [number, number],
): FilterCondition | null {
  const [from, to] = [stops[low], stops[high]];
  if (from === undefined || to === undefined) return null;
  const last = stops.length - 1;
  if (low > 0 && high < last) return { columnId, op: "between", value: [from, to] };
  if (low > 0) return { columnId, op: "gte", value: from };
  if (high < last) return { columnId, op: "lte", value: to };
  return null;
}

/** Most values one drop-down lists (PROPOSAL, D50). */
export const MAX_CHOICES = 200;

/** The distinct values of a column in order, at most `MAX_CHOICES`; null stands for empty cells. */
export function filterChoices(
  rows: ChartData["rows"],
  columnId: string,
): { values: CellValue[]; more: number } {
  const found = new Set<CellValue>(rows.map(({ data }) => data[columnId] ?? null));
  const filled = [...found].filter((value) => value !== null).sort(compareCells);
  const values = filled.slice(0, MAX_CHOICES);
  return {
    values: found.has(null) ? [...values, null] : values,
    more: filled.length - values.length,
  };
}

/** The filter for one value of a drop-down. */
export function choiceCondition(columnId: string, value: CellValue): FilterCondition {
  return value === null ? { columnId, op: "isEmpty" } : { columnId, op: "eq", value };
}

/** `filters` with the column's filter replaced, or removed when `next` is null. */
export function withFilter(
  filters: readonly FilterCondition[],
  columnId: string,
  next: FilterCondition | null,
): FilterCondition[] {
  const at = filters.findIndex((filter) => filter.columnId === columnId);
  if (at === -1) return next === null ? [...filters] : [...filters, next];
  return filters.flatMap((filter, index) =>
    index !== at ? [filter] : next === null ? [] : [next],
  );
}

/** Whether every cell that passes `narrow` also passes `wide`. */
function implies(narrow: FilterCondition, wide: FilterCondition): boolean {
  if (narrow.columnId !== wide.columnId) return false;
  // Compared part by part: the database does not keep the order of an object's keys.
  const valueOf = (filter: FilterCondition) => ("value" in filter ? filter.value : null);
  if (narrow.op === wide.op && JSON.stringify(valueOf(narrow)) === JSON.stringify(valueOf(wide))) {
    return true;
  }
  const [inner, outer] = [boundsOf(narrow), boundsOf(wide)];
  if (inner === null || outer === null) return false;
  const [low, high] = outer;
  return (
    (low === null || (inner[0] !== null && compareCells(inner[0], low) >= 0)) &&
    (high === null || (inner[1] !== null && compareCells(inner[1], high) <= 0))
  );
}

/**
 * The shared filters after "Apply for everyone", which show everyone exactly what the editor
 * sees: the editor's own filters join the shared ones, and a shared one that a new one makes
 * redundant, such as a wider range on the same column, is dropped. Null when there are too many.
 */
export function applyForEveryone(
  shared: readonly FilterCondition[],
  mine: readonly FilterCondition[],
): FilterCondition[] | null {
  const kept = shared.filter((filter) => !mine.some((own) => implies(own, filter)));
  const added = mine.filter((own) => !kept.some((filter) => implies(filter, own)));
  const next = [...kept, ...added];
  return next.length > MAX_SHARED_FILTERS ? null : next;
}
