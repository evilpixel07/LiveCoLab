import {
  checkPipeline,
  compareCells,
  matchesFilter,
  type CellValue,
  type DatasetColumn,
  type FilterCondition,
} from "@livecolab/shared";
import { describeStep } from "../datasets/steps";
import { label, type ChartData } from "../render/common";

// The chart's filters (EXP-03): the shared ones everyone sees (`filters.shared`), and one
// viewer's own, kept in their page as "My view". Both apply after the dataset's steps, all
// together, so a viewer's own filters only ever narrow what the shared ones leave.

const NO_FILTERS: readonly FilterCondition[] = [];

/**
 * The filters a chart is drawn with, in words for its description (EXP-06): empty without any,
 * else a sentence for those for everyone and one for this viewer's own.
 */
export function filtersText(
  shared: readonly FilterCondition[],
  mine: readonly FilterCondition[],
  columns: readonly DatasetColumn[],
): string {
  const words = (filters: readonly FilterCondition[]) =>
    filters.map((condition) => describeStep({ type: "filter", id: "", condition }, columns));
  return [
    ...(shared.length > 0 ? [`Filtered for everyone: ${words(shared).join("; ")}.`] : []),
    ...(mine.length > 0 ? [`Filtered in my view: ${words(mine).join("; ")}.`] : []),
  ].join(" ");
}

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

/** Most values a drop-down shows at once (D50); its search reaches all of them. */
export const MAX_CHOICES = 200;

/** Every distinct value of a column in order; null, last, stands for empty cells. */
export function columnValues(rows: ChartData["rows"], columnId: string): CellValue[] {
  const found = new Set<CellValue>(rows.map(({ data }) => data[columnId] ?? null));
  const filled = [...found].filter((value) => value !== null).sort(compareCells);
  return found.has(null) ? [...filled, null] : filled;
}

export function choiceText(value: CellValue): string {
  return label(value);
}

/**
 * The values to show for a search, at most `MAX_CHOICES`, and how many match. Every value can be
 * found: one that equals the search comes first, then those that start with it, then the rest
 * that contain it. The selected value is always shown, on top, whatever the search.
 */
export function searchChoices(
  values: readonly CellValue[],
  search: string,
  selected: CellValue | undefined,
): { shown: CellValue[]; total: number } {
  const wanted = search.trim().toLowerCase();
  const ranked: [equal: CellValue[], starts: CellValue[], contains: CellValue[]] = [[], [], []];
  for (const value of values) {
    const at = choiceText(value).toLowerCase().indexOf(wanted);
    if (at === -1) continue;
    const equal = choiceText(value).trim().length === wanted.length;
    ranked[at > 0 ? 2 : equal ? 0 : 1].push(value);
  }
  const matches = ranked.flat();
  const shown =
    selected === undefined ? matches : [selected, ...matches.filter((value) => value !== selected)];
  return { shown: shown.slice(0, MAX_CHOICES), total: matches.length };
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

/** A range with open or closed ends, for any condition that is one. */
function rangeOf(condition: FilterCondition) {
  if (condition.op === "gt") return { low: condition.value, high: null, open: true };
  if (condition.op === "lt") return { low: null, high: condition.value, open: true };
  const bounds = boundsOf(condition);
  return bounds === null ? null : { low: bounds[0], high: bounds[1], open: false };
}

/**
 * Whether every cell that passes `narrow` surely also passes `wide`. Both must apply to their
 * column, so their values are of one kind. When in doubt it is false, and both filters stay.
 */
function implies(narrow: FilterCondition, wide: FilterCondition): boolean {
  if (narrow.columnId !== wide.columnId) return false;
  // The values that pass `narrow`, where they can be listed.
  if (narrow.op === "eq") return matchesFilter(narrow.value, wide);
  if (narrow.op === "in") return narrow.value.every((value) => matchesFilter(value, wide));
  if (narrow.op === "isEmpty") return matchesFilter(null, wide);
  if (narrow.op === "neq") return wide.op === "neq" && narrow.value === wide.value;
  if (narrow.op === "contains") {
    return wide.op === "contains" && narrow.value.toLowerCase().includes(wide.value.toLowerCase());
  }
  const [inner, outer] = [rangeOf(narrow), rangeOf(wide)];
  if (inner === null) return false;
  if (inner.low !== null && inner.low === inner.high) return matchesFilter(inner.low, wide);
  if (outer === null) return false;
  // At the same bound, an open end lets less through than a closed one.
  const atBound = inner.open || !outer.open;
  return (
    (outer.low === null ||
      (inner.low !== null && (inner.low > outer.low || (inner.low === outer.low && atBound)))) &&
    (outer.high === null ||
      (inner.high !== null && (inner.high < outer.high || (inner.high === outer.high && atBound))))
  );
}

/**
 * The shared filters after "Apply for everyone", which show everyone exactly what the editor
 * sees: the editor's own filters join the shared ones, and each filter that another one makes
 * redundant, such as a wider range on the same column, is dropped. Filters that do not apply to
 * the columns there are now are never dropped, and never added. There may be more than a chart
 * can hold (`MAX_SHARED_FILTERS`).
 */
export function applyForEveryone(
  columns: readonly DatasetColumn[],
  shared: readonly FilterCondition[],
  mine: readonly FilterCondition[],
): FilterCondition[] {
  const applies = (filter: FilterCondition) => filterProblem(columns, filter) === null;
  const all = [...shared, ...mine.filter(applies)];
  const working = all.map(applies);
  return all.filter(
    (filter, index) =>
      !all.some(
        (other, at) =>
          at !== index &&
          working[at] === true &&
          working[index] === true &&
          implies(other, filter) &&
          // Of two that let the same through, the first stays.
          (at < index || !implies(filter, other)),
      ),
  );
}
