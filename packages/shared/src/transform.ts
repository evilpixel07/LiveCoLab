import { z } from "zod";
import { columnIdSchema, filterConditionSchema, type FilterCondition } from "./chartConfig.js";
import { compileExpression, EXPRESSION_MAX_LENGTH } from "./expr.js";
import { castImportCell, DATE_ORDERS, IMPORT_COLUMN_TYPES } from "./imports.js";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// The transformation pipeline (ARCHITECTURE.md section 11.2, PRD DATA-08 to DATA-10, decision
// D42): ordered steps that turn a dataset's rows into the rows its charts use. Every step is a
// pure function of its input, so the server and every client compute the same output. Steps
// name columns by ID; a column a step creates takes that step's ID (or, for an aggregate, the
// aggregate's ID), so later steps and charts can name it too.

/** Most steps in one pipeline (PROPOSAL, D42). */
export const MAX_PIPELINE_STEPS = 50;
/** Most sort keys in one sort step (PROPOSAL, D42). */
export const MAX_SORT_KEYS = 5;
/** Most group columns, and aggregates, in one group-by step (PROPOSAL, D42). */
export const MAX_GROUP_COLUMNS = 5;
export const MAX_AGGREGATES = 10;
/** Longest column name a step gives, after trimming (PROPOSAL, D42; like dataset names). */
export const COLUMN_NAME_MAX_LENGTH = 100;

export const PIPELINE_STEP_TYPES = [
  "filter",
  "sort",
  "rename",
  "cast",
  "computed",
  "groupBy",
  "dateBucket",
] as const;
export const SORT_DIRECTIONS = ["asc", "desc"] as const;
export const AGGREGATE_OPS = ["sum", "avg", "min", "max", "count"] as const;
export const DATE_BUCKET_UNITS = ["day", "week", "month"] as const;

const stepIdSchema = z.uuid();
const columnNameSchema = z
  .string()
  .trim()
  .min(1, { error: "Enter a column name." })
  .max(COLUMN_NAME_MAX_LENGTH, { error: `Use at most ${COLUMN_NAME_MAX_LENGTH} characters.` })
  .refine(isSavable, UNSAVABLE_TEXT);

const distinct = (ids: readonly string[]) => new Set(ids).size === ids.length;

const aggregateSchema = z
  .strictObject({
    id: z.uuid(),
    op: z.enum(AGGREGATE_OPS),
    /** The column to aggregate; a count without one counts rows. */
    columnId: columnIdSchema.optional(),
    name: columnNameSchema.optional(),
  })
  .refine((aggregate) => aggregate.op === "count" || aggregate.columnId !== undefined, {
    path: ["columnId"],
    error: "Choose a column to aggregate.",
  });

/** One pipeline step. Each has an ID, so a step can be shown, removed, and reported on. */
export const pipelineStepSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("filter"), id: stepIdSchema, condition: filterConditionSchema }),
  z.strictObject({
    type: z.literal("sort"),
    id: stepIdSchema,
    keys: z
      .array(z.strictObject({ columnId: columnIdSchema, direction: z.enum(SORT_DIRECTIONS) }))
      .min(1)
      .max(MAX_SORT_KEYS)
      .refine((keys) => distinct(keys.map((key) => key.columnId)), {
        error: "Sort by each column once.",
      }),
  }),
  z.strictObject({
    type: z.literal("rename"),
    id: stepIdSchema,
    columnId: columnIdSchema,
    name: columnNameSchema,
  }),
  z.strictObject({
    type: z.literal("cast"),
    id: stepIdSchema,
    columnId: columnIdSchema,
    to: z.enum(IMPORT_COLUMN_TYPES),
    /** How slash dates are read when casting to a date; without it they become empty. */
    dateOrder: z.enum(DATE_ORDERS).optional(),
  }),
  z.strictObject({
    type: z.literal("computed"),
    id: stepIdSchema,
    name: columnNameSchema,
    expression: z.string().max(EXPRESSION_MAX_LENGTH).refine(isSavable, UNSAVABLE_TEXT),
  }),
  z.strictObject({
    type: z.literal("groupBy"),
    id: stepIdSchema,
    by: z
      .array(columnIdSchema)
      .min(1)
      .max(MAX_GROUP_COLUMNS)
      .refine(distinct, { error: "Group by each column once." }),
    aggregates: z.array(aggregateSchema).min(1).max(MAX_AGGREGATES),
  }),
  z.strictObject({
    type: z.literal("dateBucket"),
    id: stepIdSchema,
    columnId: columnIdSchema,
    unit: z.enum(DATE_BUCKET_UNITS),
  }),
]);
export type PipelineStep = z.infer<typeof pipelineStepSchema>;

/** A whole pipeline: steps in order, every step and aggregate ID used once. */
export const pipelineSchema = z
  .array(pipelineStepSchema)
  .max(MAX_PIPELINE_STEPS)
  .refine(
    (steps) =>
      distinct(
        steps.flatMap((step) =>
          step.type === "groupBy" ? [step.id, ...step.aggregates.map((a) => a.id)] : [step.id],
        ),
      ),
    { error: "Each step needs its own ID." },
  );

/** A cell: text (dates as `YYYY-MM-DD`), a number, a boolean, or null when empty. */
export type TableCell = string | number | boolean | null;

export interface TableColumn {
  id: string;
  name: string;
  /** `number`, `boolean`, `date`, or `string`; any other type is treated as `string`. */
  type: string;
  /** What the values are measured in, when the source says, such as °C. */
  unit?: string | undefined;
}

export interface TableRow {
  id: string;
  data: Readonly<Record<string, unknown>>;
}

export interface Table {
  columns: TableColumn[];
  rows: TableRow[];
}

/** Why a step cannot run on its input, for an inline error beside that step. */
export interface StepError {
  stepId: string;
  stepIndex: number;
  message: string;
  /** For a computed column: where in the expression, as a 0-based character index. */
  position?: number;
}

/** Something a step did that the editor should know, such as values a cast left empty. */
export interface StepNote {
  stepId: string;
  code: "cast_emptied";
  count: number;
}

export type PipelineResult =
  { ok: true; table: Table; notes: StepNote[] } | { ok: false; error: StepError };

export type PipelineCheck = { ok: true; columns: TableColumn[] } | { ok: false; error: StepError };

/** A step checked against its input columns: its output columns and how it maps rows. */
interface PlannedStep {
  columns: TableColumn[];
  run: (rows: TableRow[]) => { rows: TableRow[]; note?: Omit<StepNote, "stepId"> };
}

type Planned = PlannedStep | { message: string; position?: number };

/** A row's cell; anything that is not text, a finite number, or a boolean reads as empty. */
export function cellOf(row: TableRow, columnId: string): TableCell {
  const value = Object.hasOwn(row.data, columnId) ? row.data[columnId] : undefined;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

const withCell = (row: TableRow, columnId: string, value: TableCell): TableRow => ({
  id: row.id,
  data: { ...row.data, [columnId]: value },
});

/** Orders two non-empty cells: numbers by value, text by letters then case, false before true. */
export function compareCells(a: Exclude<TableCell, null>, b: Exclude<TableCell, null>): number {
  const rank = (value: Exclude<TableCell, null>) =>
    typeof value === "number" ? 0 : typeof value === "string" ? 1 : 2;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  // Code-unit order, case-insensitive first: the same on every runtime, unlike a locale collator.
  const textA = String(a);
  const textB = String(b);
  const lowerA = textA.toLowerCase();
  const lowerB = textB.toLowerCase();
  if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
  return textA === textB ? 0 : textA < textB ? -1 : 1;
}

/** Ordered comparison for filters: only number with number, or text with text. */
function ordered(cell: TableCell, bound: string | number): number | null {
  if (typeof cell === "number" && typeof bound === "number") return cell - bound;
  if (typeof cell === "string" && typeof bound === "string") {
    return cell === bound ? 0 : cell < bound ? -1 : 1;
  }
  return null;
}

/**
 * Whether a cell matches a filter condition (D42). Equality is exact and typed (the number 5
 * never equals the text "5"); `neq` keeps empty cells; ordered comparisons and `between`
 * (inclusive, bounds in either order) compare numbers with numbers and text with text, which
 * orders `YYYY-MM-DD` dates; `contains` is case-insensitive on the cell's text; `in` is `eq`
 * against any listed value; only `isEmpty` matches an empty cell, apart from `neq`.
 */
export function matchesFilter(cell: TableCell, condition: FilterCondition): boolean {
  switch (condition.op) {
    case "isEmpty":
      return cell === null;
    case "eq":
      return cell !== null && cell === condition.value;
    case "neq":
      return cell === null || cell !== condition.value;
    case "in":
      return cell !== null && condition.value.some((value) => value === cell);
    case "contains":
      return cell !== null && String(cell).toLowerCase().includes(condition.value.toLowerCase());
    case "between": {
      const [first, second] = condition.value;
      const low = ordered(cell, first);
      const high = ordered(cell, second);
      if (low === null || high === null) return false;
      const reversed = (ordered(first, second) ?? 0) > 0;
      return reversed ? high >= 0 && low <= 0 : low >= 0 && high <= 0;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const difference = ordered(cell, condition.value);
      if (difference === null) return false;
      if (condition.op === "gt") return difference > 0;
      if (condition.op === "gte") return difference >= 0;
      if (condition.op === "lt") return difference < 0;
      return difference <= 0;
    }
  }
}

/** The value kind a column holds, for checking filter values against it. */
function kindOf(column: TableColumn): "number" | "boolean" | "text" {
  return column.type === "number" ? "number" : column.type === "boolean" ? "boolean" : "text";
}

function valueFits(value: unknown, kind: ReturnType<typeof kindOf>): boolean {
  return kind === "number"
    ? typeof value === "number"
    : kind === "boolean"
      ? typeof value === "boolean"
      : typeof value === "string";
}

const KIND_WORDS = { number: "a number", boolean: "true or false", text: "text" } as const;

/** Why a condition's values cannot match the column's kind of value, or null. */
function conditionProblem(condition: FilterCondition, column: TableColumn): string | null {
  const kind = kindOf(column);
  const values =
    condition.op === "isEmpty" || condition.op === "contains"
      ? []
      : Array.isArray(condition.value)
        ? condition.value
        : [condition.value];
  if (kind === "boolean" && ["gt", "gte", "lt", "lte", "between"].includes(condition.op)) {
    return `“${column.name}” holds true or false, which has no order. Use equals or is empty.`;
  }
  if (values.some((value) => !valueFits(value, kind))) {
    return `“${column.name}” holds ${KIND_WORDS[kind]}; filter it with ${KIND_WORDS[kind]}.`;
  }
  return null;
}

function columnById(columns: readonly TableColumn[], id: string): TableColumn | undefined {
  return columns.find((column) => column.id === id);
}

/** A step names a column its input lacks. The ID means nothing to people, so it is not shown. */
const MISSING_COLUMN = {
  message:
    "This step uses a column that is no longer in the data. It may have been removed by a data replacement or by an earlier step.",
};

function nameTaken(columns: readonly TableColumn[], name: string, except?: string) {
  return columns.some((column) => column.name === name && column.id !== except);
}

const takenMessage = (name: string) => ({
  message: `Another column is already named “${name}”.`,
});

/** `YYYY-MM-DD` of the day, the Monday of its week, or the first of its month; else null. */
export function bucketDate(value: TableCell, unit: (typeof DATE_BUCKET_UNITS)[number]) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return null;
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  if (unit === "day") return value;
  if (unit === "month") return `${match[1]}-${match[2]}-01`;
  // ISO weeks start on Monday. setUTCFullYear keeps years below 100 as they are.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** The text a cell is cast from: numbers as JavaScript writes them, booleans as true/false. */
const castText = (cell: Exclude<TableCell, null>) =>
  typeof cell === "string" ? cell.trim() : String(cell);

const AGGREGATE_WORDS = { sum: "Sum", avg: "Average", min: "Min", max: "Max", count: "Count" };

function planStep(step: PipelineStep, columns: TableColumn[]): Planned {
  switch (step.type) {
    case "filter": {
      const column = columnById(columns, step.condition.columnId);
      if (column === undefined) return MISSING_COLUMN;
      const problem = conditionProblem(step.condition, column);
      if (problem !== null) return { message: problem };
      const condition = step.condition;
      return {
        columns,
        run: (rows) => ({
          rows: rows.filter((row) => matchesFilter(cellOf(row, condition.columnId), condition)),
        }),
      };
    }
    case "sort": {
      for (const key of step.keys) {
        if (columnById(columns, key.columnId) === undefined) return MISSING_COLUMN;
      }
      const keys = step.keys;
      return {
        columns,
        run: (rows) => {
          // Decorated with the input position, so ties keep their order on every runtime.
          const decorated = rows.map((row, index) => ({ row, index }));
          decorated.sort((a, b) => {
            for (const key of keys) {
              const left = cellOf(a.row, key.columnId);
              const right = cellOf(b.row, key.columnId);
              // Empty cells come last in either direction.
              if (left === null || right === null) {
                if (left === right) continue;
                return left === null ? 1 : -1;
              }
              const order = compareCells(left, right);
              if (order !== 0) return key.direction === "asc" ? order : -order;
            }
            return a.index - b.index;
          });
          return { rows: decorated.map(({ row }) => row) };
        },
      };
    }
    case "rename": {
      const column = columnById(columns, step.columnId);
      if (column === undefined) return MISSING_COLUMN;
      const name = step.name.trim();
      if (nameTaken(columns, name, column.id)) return takenMessage(name);
      return {
        columns: columns.map((c) => (c.id === column.id ? { ...c, name } : c)),
        run: (rows) => ({ rows }),
      };
    }
    case "cast": {
      const column = columnById(columns, step.columnId);
      if (column === undefined) return MISSING_COLUMN;
      const choice =
        step.dateOrder === undefined
          ? { type: step.to }
          : { type: step.to, dateOrder: step.dateOrder };
      const id = column.id;
      return {
        columns: columns.map((c) => (c.id === id ? { ...c, type: step.to } : c)),
        run: (rows) => {
          let emptied = 0;
          const cast = rows.map((row) => {
            const cell = cellOf(row, id);
            if (cell === null) return withCell(row, id, null);
            const value = castImportCell(castText(cell), choice) ?? null;
            if (value === null) emptied += 1;
            return withCell(row, id, value);
          });
          return emptied === 0
            ? { rows: cast }
            : { rows: cast, note: { code: "cast_emptied", count: emptied } };
        },
      };
    }
    case "computed": {
      const name = step.name.trim();
      if (nameTaken(columns, name)) return takenMessage(name);
      const compiled = compileExpression(step.expression, columns);
      if (!compiled.ok) return compiled.error;
      const { evaluate } = compiled.expression;
      const id = step.id;
      return {
        columns: [...columns, { id, name, type: "number" }],
        run: (rows) => ({ rows: rows.map((row) => withCell(row, id, evaluate(row.data))) }),
      };
    }
    case "groupBy": {
      const by: TableColumn[] = [];
      for (const id of step.by) {
        const column = columnById(columns, id);
        if (column === undefined) return MISSING_COLUMN;
        by.push(column);
      }
      const outputs: {
        id: string;
        op: (typeof AGGREGATE_OPS)[number];
        source?: TableColumn;
        column: TableColumn;
      }[] = [];
      for (const aggregate of step.aggregates) {
        const source =
          aggregate.columnId === undefined ? undefined : columnById(columns, aggregate.columnId);
        if (aggregate.columnId !== undefined && source === undefined) {
          return MISSING_COLUMN;
        }
        if ((aggregate.op === "sum" || aggregate.op === "avg") && source?.type !== "number") {
          return {
            message: `${AGGREGATE_WORDS[aggregate.op]} needs a number column; “${source?.name ?? ""}” is not one.`,
          };
        }
        if (
          (aggregate.op === "min" || aggregate.op === "max") &&
          source?.type !== "number" &&
          source?.type !== "date"
        ) {
          return {
            message: `${AGGREGATE_WORDS[aggregate.op]} needs a number or date column; “${source?.name ?? ""}” is neither.`,
          };
        }
        const name =
          aggregate.name?.trim() ??
          (source === undefined
            ? AGGREGATE_WORDS[aggregate.op]
            : `${AGGREGATE_WORDS[aggregate.op]} of ${source.name}`);
        const type =
          aggregate.op === "min" || aggregate.op === "max" ? (source?.type ?? "number") : "number";
        outputs.push({
          id: aggregate.id,
          op: aggregate.op,
          ...(source === undefined ? {} : { source }),
          column: {
            id: aggregate.id,
            name,
            type,
            // A count is a number of rows, whatever the column measures.
            ...(aggregate.op === "count" || source?.unit === undefined
              ? {}
              : { unit: source.unit }),
          },
        });
      }
      const outputColumns = [...by, ...outputs.map((output) => output.column)];
      const names = outputColumns.map((column) => column.name);
      const duplicate = names.find((name, index) => names.indexOf(name) !== index);
      if (duplicate !== undefined) return takenMessage(duplicate);
      return {
        columns: outputColumns,
        run: (rows) => {
          // Groups in order of their first row; a group's row takes that first row's ID.
          const groups = new Map<string, TableRow[]>();
          for (const row of rows) {
            const key = JSON.stringify(
              by.map((column) => {
                const cell = cellOf(row, column.id);
                return [typeof cell, cell];
              }),
            );
            const group = groups.get(key);
            if (group === undefined) groups.set(key, [row]);
            else group.push(row);
          }
          const result: TableRow[] = [];
          for (const members of groups.values()) {
            const first = members[0] as TableRow;
            const data: Record<string, TableCell> = {};
            for (const column of by) data[column.id] = cellOf(first, column.id);
            for (const output of outputs) {
              data[output.id] = aggregate(output.op, output.source, members);
            }
            result.push({ id: first.id, data });
          }
          return { rows: result };
        },
      };
    }
    case "dateBucket": {
      const column = columnById(columns, step.columnId);
      if (column === undefined) return MISSING_COLUMN;
      if (column.type !== "date") {
        return { message: `“${column.name}” is not a date column. Cast it to a date first.` };
      }
      const { unit } = step;
      const id = column.id;
      return {
        columns,
        run: (rows) => ({
          rows: rows.map((row) => withCell(row, id, bucketDate(cellOf(row, id), unit))),
        }),
      };
    }
  }
}

/**
 * Combines a group's cells: `count` counts the rows, or with a column its non-empty cells;
 * `sum` and `avg` use the numbers; `min` and `max` the numbers or dates. Empty cells are
 * skipped, and a group with nothing to combine gives an empty cell (a count gives 0).
 */
function aggregate(
  op: (typeof AGGREGATE_OPS)[number],
  source: TableColumn | undefined,
  rows: readonly TableRow[],
): TableCell {
  if (source === undefined) return rows.length;
  const cells = rows
    .map((row) => cellOf(row, source.id))
    .filter((cell): cell is Exclude<TableCell, null> => cell !== null);
  if (op === "count") return cells.length;
  if (op === "min" || op === "max") {
    const fitting = cells.filter((cell) =>
      source.type === "number" ? typeof cell === "number" : typeof cell === "string",
    );
    if (fitting.length === 0) return null;
    return fitting.reduce((best, cell) => {
      const order = compareCells(cell, best);
      return op === "min" ? (order < 0 ? cell : best) : order > 0 ? cell : best;
    });
  }
  const numbers = cells.filter((cell): cell is number => typeof cell === "number");
  if (numbers.length === 0) return null;
  const sum = numbers.reduce((total, value) => total + value, 0);
  if (!Number.isFinite(sum)) return null;
  return op === "sum" ? sum : sum / numbers.length;
}

/** Checks the steps against the columns, without rows: the output columns, or the first error. */
export function checkPipeline(
  columns: readonly TableColumn[],
  steps: readonly PipelineStep[],
): PipelineCheck {
  let current = [...columns];
  for (const [stepIndex, step] of steps.entries()) {
    const planned = planStep(step, current);
    if (!("run" in planned))
      return { ok: false, error: { stepId: step.id, stepIndex, ...planned } };
    current = planned.columns;
  }
  return { ok: true, columns: current };
}

/**
 * Runs the steps in order on a table. The input is not changed. Stops at the first step that
 * cannot run on its input (a missing column, a name already taken, a refused expression).
 */
export function applyPipeline(table: Table, steps: readonly PipelineStep[]): PipelineResult {
  let columns = [...table.columns];
  let rows = table.rows;
  const notes: StepNote[] = [];
  for (const [stepIndex, step] of steps.entries()) {
    const planned = planStep(step, columns);
    if (!("run" in planned))
      return { ok: false, error: { stepId: step.id, stepIndex, ...planned } };
    const result = planned.run(rows);
    columns = planned.columns;
    rows = result.rows;
    if (result.note !== undefined) notes.push({ stepId: step.id, ...result.note });
  }
  return { ok: true, table: { columns, rows }, notes };
}
