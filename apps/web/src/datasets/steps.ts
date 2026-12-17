import {
  checkPipeline,
  type FilterCondition,
  type PipelineStep,
  type TableColumn,
} from "@livecolab/shared";

/** Output rows the dataset preview shows (PROPOSAL, D44); the count says how many there are. */
export const PREVIEW_ROW_LIMIT = 100;

export const STEP_TYPE_LABELS: Record<PipelineStep["type"], string> = {
  filter: "Filter",
  sort: "Sort",
  rename: "Rename column",
  cast: "Change column type",
  computed: "Computed column",
  groupBy: "Group by",
  dateBucket: "Date bucket",
};

export type FilterOp = FilterCondition["op"];

export const FILTER_OP_LABELS: Record<FilterOp, string> = {
  eq: "equals",
  neq: "does not equal",
  gt: "is greater than",
  gte: "is at least",
  lt: "is less than",
  lte: "is at most",
  between: "is between",
  contains: "contains",
  in: "is one of",
  isEmpty: "is empty",
};

const FILTER_OP_SYMBOLS: Record<FilterOp, string> = {
  eq: "is",
  neq: "is not",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  between: "between",
  contains: "contains",
  in: "is one of",
  isEmpty: "is empty",
};

export const AGGREGATE_LABELS = {
  sum: "Sum",
  avg: "Average",
  min: "Minimum",
  max: "Maximum",
  count: "Count",
} as const;

export const COLUMN_TYPE_LABELS: Record<string, string> = {
  number: "number",
  boolean: "true/false",
  date: "date",
  string: "text",
};

/** A step in words, for its chip. */
export interface DescribedStep {
  step: PipelineStep;
  text: string;
}

const GONE = "a removed column";

function nameOf(columns: readonly TableColumn[], id: string): string {
  return columns.find((column) => column.id === id)?.name ?? GONE;
}

function valueText(value: string | number | boolean): string {
  return typeof value === "string" ? `“${value}”` : String(value);
}

function filterText(condition: FilterCondition, columns: readonly TableColumn[]): string {
  const column = nameOf(columns, condition.columnId);
  const op = FILTER_OP_SYMBOLS[condition.op];
  switch (condition.op) {
    case "isEmpty":
      return `${column} ${op}`;
    case "between":
      return `${column} ${op} ${valueText(condition.value[0])} and ${valueText(condition.value[1])}`;
    case "in":
      return `${column} ${op} ${condition.value.map(valueText).join(", ")}`;
    default:
      return `${column} ${op} ${valueText(condition.value)}`;
  }
}

/** One step in words, naming columns as they are when the step runs. */
export function describeStep(step: PipelineStep, columns: readonly TableColumn[]): string {
  switch (step.type) {
    case "filter":
      return filterText(step.condition, columns);
    case "sort":
      return `${step.keys
        .map(
          (key) =>
            `${nameOf(columns, key.columnId)} ${key.direction === "asc" ? "ascending" : "descending"}`,
        )
        .join(", then ")}`;
    case "rename":
      return `${nameOf(columns, step.columnId)} to ${step.name}`;
    case "cast":
      return `${nameOf(columns, step.columnId)} as ${COLUMN_TYPE_LABELS[step.to] ?? step.to}`;
    case "computed":
      return `${step.name} = ${step.expression}`;
    case "groupBy":
      return `${step.by.map((id) => nameOf(columns, id)).join(", ")}: ${step.aggregates
        .map((aggregate) =>
          aggregate.name !== undefined
            ? aggregate.name
            : aggregate.columnId === undefined
              ? AGGREGATE_LABELS[aggregate.op]
              : `${AGGREGATE_LABELS[aggregate.op]} of ${nameOf(columns, aggregate.columnId)}`,
        )
        .join(", ")}`;
    case "dateBucket":
      return `${nameOf(columns, step.columnId)} by ${step.unit}`;
  }
}

/**
 * Every step in words, in order. Each step names the columns of its own input: a column renamed
 * or created by an earlier step reads by its new name. After a step that cannot run, later
 * steps read the columns as they were before it.
 */
export function describeSteps(
  columns: readonly TableColumn[],
  steps: readonly PipelineStep[],
): DescribedStep[] {
  let current = [...columns];
  return steps.map((step) => {
    const text = describeStep(step, current);
    const check = checkPipeline(current, [step]);
    if (check.ok) current = check.columns;
    return { step, text };
  });
}

/** The steps without their filters: what Clear filters saves. Filters never add columns. */
export function withoutFilters(steps: readonly PipelineStep[]): PipelineStep[] {
  return steps.filter((step) => step.type !== "filter");
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A filter value typed by the editor, read for the column's type: a number for a number column,
 * true or false for a true/false column, `YYYY-MM-DD` for a date column, otherwise the text.
 */
export function parseFilterValue(
  text: string,
  columnType: string,
): { ok: true; value: string | number | boolean } | { ok: false; message: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, message: "Enter a value." };
  switch (columnType) {
    case "number": {
      const value = Number(trimmed);
      return Number.isFinite(value)
        ? { ok: true, value }
        : { ok: false, message: "Enter a number." };
    }
    case "boolean":
      if (trimmed === "true" || trimmed === "false") return { ok: true, value: trimmed === "true" };
      return { ok: false, message: "Enter true or false." };
    case "date":
      return DATE_PATTERN.test(trimmed)
        ? { ok: true, value: trimmed }
        : { ok: false, message: "Enter a date as YYYY-MM-DD." };
    default:
      return { ok: true, value: trimmed };
  }
}

/**
 * The filter condition for an operator and the values typed for it, or what to fix. `between`
 * takes two values; `in` takes a comma-separated list; `isEmpty` takes none.
 */
export function buildFilterCondition(
  column: TableColumn,
  op: FilterOp,
  first: string,
  second: string,
): { ok: true; condition: FilterCondition } | { ok: false; message: string } {
  const columnId = column.id;
  switch (op) {
    case "isEmpty":
      return { ok: true, condition: { columnId, op } };
    case "contains": {
      const value = first.trim();
      return value === ""
        ? { ok: false, message: "Enter a value." }
        : { ok: true, condition: { columnId, op, value } };
    }
    case "in": {
      const values: (string | number | boolean)[] = [];
      for (const part of first.split(",")) {
        if (part.trim() === "") continue;
        const parsed = parseFilterValue(part, column.type);
        if (!parsed.ok) return parsed;
        values.push(parsed.value);
      }
      return values.length === 0
        ? { ok: false, message: "Enter at least one value, separated by commas." }
        : { ok: true, condition: { columnId, op, value: values } };
    }
    case "between": {
      const low = parseFilterValue(first, column.type);
      if (!low.ok) return low;
      const high = parseFilterValue(second, column.type);
      if (!high.ok) return high;
      if (typeof low.value === "boolean" || typeof high.value === "boolean") {
        return { ok: false, message: "True/false values have no order. Use equals instead." };
      }
      return { ok: true, condition: { columnId, op, value: [low.value, high.value] } };
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const parsed = parseFilterValue(first, column.type);
      if (!parsed.ok) return parsed;
      if (typeof parsed.value === "boolean") {
        return { ok: false, message: "True/false values have no order. Use equals instead." };
      }
      return { ok: true, condition: { columnId, op, value: parsed.value } };
    }
    case "eq":
    case "neq": {
      const parsed = parseFilterValue(first, column.type);
      return parsed.ok ? { ok: true, condition: { columnId, op, value: parsed.value } } : parsed;
    }
  }
}

/** A value with its object keys sorted, so two equal step lists serialize the same. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
}

/**
 * Whether two step lists are the same, whatever their key order (the database does not keep
 * it). A `409` whose latest steps equal the ones sent means the earlier save went through and
 * only its answer was lost (D43), so the steps count as saved.
 */
export function sameSteps(a: readonly PipelineStep[], b: readonly PipelineStep[]): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

const MOVES_TO_END =
  "Steps can’t be edited or reordered: to change one, remove it and add it again, which puts it at the end.";

/**
 * Why the step at `index` cannot be removed yet, in words, or null when it can. A later step
 * that depends on it (a column it makes or renames) would stop working; the text names both
 * steps and says to remove the later one first. A step that already cannot run blocks every save
 * until it is removed, so removing another step is refused with that reason.
 */
export function explainRemoval(
  columns: readonly TableColumn[],
  steps: readonly PipelineStep[],
  index: number,
): string | null {
  const described = describeSteps(columns, steps);
  const label = (i: number) => {
    const entry = described[i];
    return entry === undefined
      ? `step ${i + 1}`
      : `step ${i + 1} (${STEP_TYPE_LABELS[entry.step.type]}: ${entry.text})`;
  };
  const before = checkPipeline(columns, steps);
  if (!before.ok && before.error.stepIndex !== index) {
    const failing = before.error.stepIndex;
    return `${capitalize(label(failing))} cannot run: ${before.error.message} Remove it first; the steps can’t be saved until every step runs.`;
  }
  const after = checkPipeline(
    columns,
    steps.filter((_, i) => i !== index),
  );
  if (after.ok) return null;
  const dependent =
    after.error.stepIndex >= index ? after.error.stepIndex + 1 : after.error.stepIndex;
  return `${capitalize(label(index))} can’t be removed while ${label(dependent)} depends on it. Remove step ${dependent + 1} first. ${MOVES_TO_END}`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
