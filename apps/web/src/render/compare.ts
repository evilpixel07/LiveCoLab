import type { CellValue, DatasetColumn } from "@livecolab/shared";
import { label, type Aggregate, type ChartData, type ComparisonLayer } from "./common";

// Drawing a second dataset with the chart's own (EXP-04): both use the match field as their x
// axis, with every value of either one at the same place, so a missing value is a gap (D51).

type Row = ChartData["rows"][number];

/** A place on a category axis: one value, or with `each`, one occurrence of it. */
export interface Slot {
  key: string;
  /** Finds the category again after an update: the row's own ID when each row has a place. */
  id: string;
  label: string;
  value: CellValue;
}

/**
 * The places the rows take on the axis, in order, and the rows at each. With `each`, every row
 * has its own place, as in a chart without aggregation; otherwise each distinct value has one.
 */
export function slotsOf(
  rows: readonly Row[],
  columnId: string,
  each: boolean,
): { slots: Slot[]; at: ReadonlyMap<string, readonly Row[]> } {
  const slots: Slot[] = [];
  const at = new Map<string, Row[]>();
  const seen = new Map<string, number>();
  for (const row of rows) {
    const value = row.data[columnId] ?? null;
    const text = label(value);
    const count = seen.get(text) ?? 0;
    seen.set(text, count + 1);
    const key = each ? `${count} ${text}` : text;
    const there = at.get(key);
    if (there === undefined) {
      at.set(key, [row]);
      slots.push({ key, id: each ? row.id : text, label: text, value });
    } else there.push(row);
  }
  return { slots, at };
}

type Order = (a: Slot, b: Slot) => number;

/** Ascending or descending, with empty values last. */
function byValue(direction: 1 | -1): Order {
  return (a, b) => {
    if (a.value === null || b.value === null) {
      return Number(a.value === null) - Number(b.value === null);
    }
    return a.value === b.value ? 0 : a.value < b.value ? -direction : direction;
  };
}

/**
 * The chart's own places in their order, with those only `other` has added where they belong:
 * by value among numbers or dates that are in order, otherwise after the value they follow in
 * `other`.
 */
export function alignSlots(
  main: readonly Slot[],
  other: readonly Slot[],
  ordered: boolean,
): Slot[] {
  const own = new Set(main.map(({ key }) => key));
  const extra = other.filter(({ key }) => !own.has(key));
  if (extra.length === 0) return [...main];
  if (ordered) {
    const order = [byValue(1), byValue(-1)].find((compare) =>
      main.every((slot, index) => {
        const previous = main[index - 1];
        return previous === undefined || compare(previous, slot) <= 0;
      }),
    );
    if (order !== undefined) return [...main, ...extra].sort(order);
  }
  const after = new Map<string | null, Slot[]>();
  let follows: string | null = null;
  for (const slot of other) {
    if (own.has(slot.key)) {
      follows = slot.key;
      continue;
    }
    const there = after.get(follows);
    if (there === undefined) after.set(follows, [slot]);
    else there.push(slot);
  }
  return [
    ...(after.get(null) ?? []),
    ...main.flatMap((slot) => [slot, ...(after.get(slot.key) ?? [])]),
  ];
}

/** Whether the values of both columns have an order of their own. */
export function isOrdered(...columns: readonly DatasetColumn[]): boolean {
  return columns.every(({ type }) => type === "number" || type === "date");
}

/**
 * Round axis ends and steps around the values of two charts, so that both use one scale.
 * `zero` keeps 0 on the axis; otherwise the values keep a margin to the ends.
 */
export function sharedAxis(
  values: readonly number[],
  { zero, margin }: { zero: boolean; margin: number },
): { min: number; max: number; interval: number } {
  let low = zero ? 0 : Infinity;
  let high = zero ? 0 : -Infinity;
  for (const value of values) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  if (low > high) [low, high] = [0, 1];
  if (low === high) [low, high] = zero ? [0, 1] : [low - 1, high + 1];
  const room = (high - low) * margin;
  [low, high] = [low - room, high + room];
  const rough = (high - low) / 5;
  const power = 10 ** Math.floor(Math.log10(rough));
  const interval = ([1, 2, 5, 10].find((step) => step * power >= rough * 0.999) ?? 10) * power;
  // Steps such as 0.1 add up with rounding errors that would show on the axis.
  const round = (steps: number) => Number((steps * interval).toPrecision(12));
  return {
    min: round(Math.floor(low / interval + 1e-9)),
    max: round(Math.ceil(high / interval - 1e-9)),
    interval,
  };
}

/** What a heatmap's colors stand for: a count of rows, or the value field with its unit. */
export function measureOf(column: DatasetColumn, aggregate: Aggregate): string {
  if (aggregate === "count") return "count";
  const unit = column.unit?.trim();
  const name = column.name.trim();
  return unit ? `${name} (${unit})` : name;
}

/**
 * Whether two heatmaps show the same measure in the same units, so that one color scale serves
 * both (D52): value fields with the same name, ignoring case and spaces, and the same unit or
 * none. Counts always are.
 */
export function sameMeasure(own: DatasetColumn, other: DatasetColumn, aggregate: Aggregate) {
  if (aggregate === "count") return true;
  const name = (column: DatasetColumn) => column.name.replace(/\s+/g, "").toLowerCase();
  const unit = (column: DatasetColumn) => column.unit?.trim() ?? "";
  return name(own) === name(other) && unit(own) === unit(other);
}

/** Distinct values of the match fields that both datasets have, and that only one has. */
export function matchCounts(
  mainRows: readonly Row[],
  { join, otherJoin, rows }: ComparisonLayer,
): { both: number; onlyMain: number; onlyOther: number } {
  const valuesOf = (from: readonly Row[], { id }: DatasetColumn) =>
    new Set(from.map(({ data }) => label(data[id])));
  const own = valuesOf(mainRows, join);
  const other = valuesOf(rows, otherJoin);
  let both = 0;
  for (const value of own) if (other.has(value)) both += 1;
  return { both, onlyMain: own.size - both, onlyOther: other.size - both };
}
