import type { DATE_BUCKET_UNITS } from "@livecolab/shared";
import {
  AGGREGATE_OPS,
  EXPRESSION_MAX_LENGTH,
  IMPORT_COLUMN_TYPES,
  MAX_AGGREGATES,
  MAX_SORT_KEYS,
  PIPELINE_STEP_TYPES,
  type PipelineStep,
  type TableColumn,
} from "@livecolab/shared";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { AlertIcon } from "../components/icons";
import {
  AGGREGATE_LABELS,
  buildFilterCondition,
  COLUMN_TYPE_LABELS,
  FILTER_OP_LABELS,
  STEP_TYPE_LABELS,
  type FilterOp,
} from "./steps";

/** Why a step was not added: the message, and for an expression the character it refers to. */
export interface StepProblem {
  message: string;
  position?: number;
  /** The field to mark, when the form can tell; otherwise the step's main field. */
  field?: "name";
}

/** Adds a step: null once it is on its way to being saved, or why it cannot be added. */
export type AddStep = (step: PipelineStep) => StepProblem | null;

interface FormProps {
  columns: readonly TableColumn[];
  disabled: boolean;
  onAdd: AddStep;
}

function newId(): string {
  return crypto.randomUUID();
}

function problemText(problem: StepProblem): string {
  return problem.position === undefined
    ? problem.message
    : `${problem.message} (character ${problem.position + 1})`;
}

/** The selected column, or the first one when the selection is gone (a step changed them). */
function pick(columns: readonly TableColumn[], id: string): TableColumn | undefined {
  return columns.find((column) => column.id === id) ?? columns[0];
}

function ColumnSelect({
  label,
  columns,
  value,
  onChange,
  extra,
}: {
  label: string;
  columns: readonly TableColumn[];
  value: string;
  onChange: (id: string) => void;
  extra?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="field-input"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {extra}
        {columns.map((column) => (
          <option key={column.id} value={column.id}>
            {column.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function TextField({
  label,
  value,
  onChange,
  hint,
  invalid,
  errorId,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  hint?: string;
  invalid?: boolean;
  errorId?: string;
  maxLength?: number;
}) {
  const id = useId();
  const hintId = useId();
  const describedBy = [hint === undefined ? null : hintId, invalid === true ? errorId : null]
    .filter((part) => part !== null && part !== undefined)
    .join(" ");
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="field-input"
        value={value}
        maxLength={maxLength}
        aria-invalid={invalid === true || undefined}
        aria-describedby={describedBy === "" ? undefined : describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint === undefined ? null : (
        <span className="meta" id={hintId}>
          {hint}
        </span>
      )}
    </div>
  );
}

/**
 * The shared frame of each step form: its fields, the inline error, and Add step. `submit`
 * builds the step, or returns what to fix; the form clears after a step is added.
 */
function StepFormFrame({
  disabled,
  onAdd,
  build,
  onAdded,
  children,
}: {
  disabled: boolean;
  onAdd: AddStep;
  build: () => PipelineStep | StepProblem;
  onAdded: () => void;
  children: (error: { id: string; problem: StepProblem | null }) => ReactNode;
}) {
  const errorId = useId();
  const [problem, setProblem] = useState<StepProblem | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const built = build();
    const refused = "type" in built ? onAdd(built) : built;
    setProblem(refused);
    if (refused === null) onAdded();
  }

  return (
    <form className="step-form" onSubmit={submit} noValidate>
      <div className="step-form-fields">{children({ id: errorId, problem })}</div>
      {problem === null ? null : (
        <p className="field-error" id={errorId} role="alert">
          <AlertIcon small />
          {problemText(problem)}
        </p>
      )}
      <div className="step-form-actions">
        <button
          type="submit"
          className="button button-primary"
          aria-disabled={disabled || undefined}
        >
          Add step
        </button>
      </div>
    </form>
  );
}

const FILTER_OPS = Object.keys(FILTER_OP_LABELS) as FilterOp[];

function FilterForm({ columns, disabled, onAdd }: FormProps) {
  const [columnId, setColumnId] = useState("");
  const [op, setOp] = useState<FilterOp>("eq");
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const opId = useId();
  const column = pick(columns, columnId);
  const type = column === undefined ? "" : (COLUMN_TYPE_LABELS[column.type] ?? "text");

  return (
    <StepFormFrame
      disabled={disabled}
      onAdd={onAdd}
      build={() => {
        if (column === undefined) return { message: "Choose a column." };
        const built = buildFilterCondition(column, op, first, second);
        return built.ok ? { type: "filter", id: newId(), condition: built.condition } : built;
      }}
      onAdded={() => {
        setFirst("");
        setSecond("");
      }}
    >
      {() => (
        <>
          <ColumnSelect
            label="Column"
            columns={columns}
            value={column?.id ?? ""}
            onChange={setColumnId}
          />
          <div className="field">
            <label className="field-label" htmlFor={opId}>
              Condition
            </label>
            <select
              id={opId}
              className="field-input"
              value={op}
              onChange={(event) => setOp(event.target.value as FilterOp)}
            >
              {FILTER_OPS.map((value) => (
                <option key={value} value={value}>
                  {FILTER_OP_LABELS[value]}
                </option>
              ))}
            </select>
          </div>
          {op === "isEmpty" ? null : (
            <TextField
              label={op === "between" ? "From" : op === "in" ? "Values" : "Value"}
              value={first}
              onChange={setFirst}
              hint={
                op === "in"
                  ? `Separate values with commas. The column holds ${type}.`
                  : `The column holds ${type}.`
              }
            />
          )}
          {op === "between" ? <TextField label="To" value={second} onChange={setSecond} /> : null}
        </>
      )}
    </StepFormFrame>
  );
}

interface SortKeyDraft {
  key: string;
  columnId: string;
  direction: "asc" | "desc";
}

function SortForm({ columns, disabled, onAdd }: FormProps) {
  const [keys, setKeys] = useState<SortKeyDraft[]>([
    { key: newId(), columnId: "", direction: "asc" },
  ]);
  const update = (index: number, change: Partial<SortKeyDraft>) =>
    setKeys((current) => current.map((key, i) => (i === index ? { ...key, ...change } : key)));

  return (
    <StepFormFrame
      disabled={disabled}
      onAdd={onAdd}
      build={() => ({
        type: "sort",
        id: newId(),
        keys: keys.map((key) => ({
          columnId: pick(columns, key.columnId)?.id ?? "",
          direction: key.direction,
        })),
      })}
      onAdded={() => setKeys([{ key: newId(), columnId: "", direction: "asc" }])}
    >
      {() => (
        <>
          {keys.map((key, index) => (
            <SortKeyFields
              key={key.key}
              index={index}
              columns={columns}
              draft={key}
              onChange={(change) => update(index, change)}
              onRemove={
                keys.length > 1
                  ? () => setKeys((current) => current.filter((_, i) => i !== index))
                  : undefined
              }
            />
          ))}
          {keys.length < MAX_SORT_KEYS ? (
            <button
              type="button"
              className="button step-form-more"
              onClick={() =>
                setKeys((current) => [...current, { key: newId(), columnId: "", direction: "asc" }])
              }
            >
              Add a sort column
            </button>
          ) : null}
        </>
      )}
    </StepFormFrame>
  );
}

function SortKeyFields({
  index,
  columns,
  draft,
  onChange,
  onRemove,
}: {
  index: number;
  columns: readonly TableColumn[];
  draft: SortKeyDraft;
  onChange: (change: Partial<SortKeyDraft>) => void;
  onRemove: (() => void) | undefined;
}) {
  const directionId = useId();
  const label = index === 0 ? "Sort by" : "Then by";
  return (
    <div className="step-form-group">
      <ColumnSelect
        label={label}
        columns={columns}
        value={pick(columns, draft.columnId)?.id ?? ""}
        onChange={(columnId) => onChange({ columnId })}
      />
      <div className="field">
        <label className="field-label" htmlFor={directionId}>
          {`Order ${index + 1}`}
        </label>
        <select
          id={directionId}
          className="field-input"
          value={draft.direction}
          onChange={(event) => onChange({ direction: event.target.value as "asc" | "desc" })}
        >
          <option value="asc">Ascending</option>
          <option value="desc">Descending</option>
        </select>
      </div>
      {onRemove === undefined ? null : (
        <button type="button" className="button" onClick={onRemove}>
          {`Remove sort column ${index + 1}`}
        </button>
      )}
    </div>
  );
}

function RenameForm({ columns, disabled, onAdd }: FormProps) {
  const [columnId, setColumnId] = useState("");
  const [name, setName] = useState("");
  const column = pick(columns, columnId);
  return (
    <StepFormFrame
      disabled={disabled}
      onAdd={onAdd}
      build={() =>
        column === undefined
          ? { message: "Choose a column." }
          : { type: "rename", id: newId(), columnId: column.id, name }
      }
      onAdded={() => setName("")}
    >
      {() => (
        <>
          <ColumnSelect
            label="Column"
            columns={columns}
            value={column?.id ?? ""}
            onChange={setColumnId}
          />
          <TextField label="New name" value={name} onChange={setName} maxLength={100} />
        </>
      )}
    </StepFormFrame>
  );
}

function CastForm({ columns, disabled, onAdd }: FormProps) {
  const [columnId, setColumnId] = useState("");
  const [to, setTo] = useState<(typeof IMPORT_COLUMN_TYPES)[number]>("number");
  const [dateOrder, setDateOrder] = useState<"" | "dmy" | "mdy">("");
  const toId = useId();
  const orderId = useId();
  const column = pick(columns, columnId);
  return (
    <StepFormFrame
      disabled={disabled}
      onAdd={onAdd}
      build={() =>
        column === undefined
          ? { message: "Choose a column." }
          : {
              type: "cast",
              id: newId(),
              columnId: column.id,
              to,
              ...(to === "date" && dateOrder !== "" ? { dateOrder } : {}),
            }
      }
      onAdded={() => undefined}
    >
      {() => (
        <>
          <ColumnSelect
            label="Column"
            columns={columns}
            value={column?.id ?? ""}
            onChange={setColumnId}
          />
          <div className="field">
            <label className="field-label" htmlFor={toId}>
              New type
            </label>
            <select
              id={toId}
              className="field-input"
              value={to}
              onChange={(event) => setTo(event.target.value as typeof to)}
            >
              {IMPORT_COLUMN_TYPES.map((value) => (
                <option key={value} value={value}>
                  {COLUMN_TYPE_LABELS[value]}
                </option>
              ))}
            </select>
          </div>
          {to === "date" ? (
            <div className="field">
              <label className="field-label" htmlFor={orderId}>
                Slash dates
              </label>
              <select
                id={orderId}
                className="field-input"
                value={dateOrder}
                onChange={(event) => setDateOrder(event.target.value as typeof dateOrder)}
              >
                <option value="">Leave empty (YYYY-MM-DD only)</option>
                <option value="dmy">Day/month/year</option>
                <option value="mdy">Month/day/year</option>
              </select>
            </div>
          ) : null}
        </>
      )}
    </StepFormFrame>
  );
}

function ComputedForm({ columns, disabled, onAdd }: FormProps) {
  const [name, setName] = useState("");
  const [expression, setExpression] = useState("");
  return (
    <StepFormFrame
      disabled={disabled}
      onAdd={onAdd}
      build={() => {
        const trimmed = name.trim();
        if (trimmed === "") return { message: "Enter a column name.", field: "name" };
        if (columns.some((column) => column.name === trimmed)) {
          return { message: `Another column is already named “${trimmed}”.`, field: "name" };
        }
        return { type: "computed", id: newId(), name: trimmed, expression };
      }}
      onAdded={() => {
        setName("");
        setExpression("");
      }}
    >
      {({ id, problem }) => (
        <>
          <TextField
            label="Column name"
            value={name}
            onChange={setName}
            maxLength={100}
            invalid={problem?.field === "name"}
            errorId={id}
          />
          <TextField
            label="Expression"
            value={expression}
            onChange={setExpression}
            maxLength={EXPRESSION_MAX_LENGTH}
            invalid={problem !== null && problem.field !== "name"}
            errorId={id}
            hint={`Use numbers, number columns, + - * /, parentheses, and round, abs, min, max, or log. Write names with spaces in [brackets]. Number columns: ${
              columns
                .filter((column) => column.type === "number")
                .map((column) => column.name)
                .join(", ") || "none"
            }.`}
          />
        </>
      )}
    </StepFormFrame>
  );
}

interface AggregateDraft {
  key: string;
  op: (typeof AGGREGATE_OPS)[number];
  /** "" counts rows. */
  columnId: string;
}

function GroupByForm({ columns, disabled, onAdd }: FormProps) {
  const [by, setBy] = useState<string[]>([]);
  const [aggregates, setAggregates] = useState<AggregateDraft[]>([
    { key: newId(), op: "count", columnId: "" },
  ]);
  const legendId = useId();
  const update = (index: number, change: Partial<AggregateDraft>) =>
    setAggregates((current) => current.map((a, i) => (i === index ? { ...a, ...change } : a)));
  return (
    <StepFormFrame
      disabled={disabled}
      onAdd={onAdd}
      build={() => {
        const groups = columns.filter((column) => by.includes(column.id)).map((c) => c.id);
        if (groups.length === 0) return { message: "Choose at least one column to group by." };
        return {
          type: "groupBy",
          id: newId(),
          by: groups,
          aggregates: aggregates.map((aggregate) => {
            const source =
              aggregate.op === "count"
                ? columns.find((column) => column.id === aggregate.columnId)
                : pick(columns, aggregate.columnId);
            return {
              id: newId(),
              op: aggregate.op,
              ...(source === undefined ? {} : { columnId: source.id }),
            };
          }),
        };
      }}
      onAdded={() => {
        setBy([]);
        setAggregates([{ key: newId(), op: "count", columnId: "" }]);
      }}
    >
      {() => (
        <>
          <fieldset className="step-form-choices" aria-labelledby={legendId}>
            <legend id={legendId} className="field-label">
              Group by
            </legend>
            {columns.map((column) => (
              <label key={column.id} className="step-form-check">
                <input
                  type="checkbox"
                  checked={by.includes(column.id)}
                  onChange={(event) =>
                    setBy((current) =>
                      event.target.checked
                        ? [...current, column.id]
                        : current.filter((id) => id !== column.id),
                    )
                  }
                />
                {column.name}
              </label>
            ))}
          </fieldset>
          {aggregates.map((aggregate, index) => (
            <AggregateFields
              key={aggregate.key}
              index={index}
              columns={columns}
              draft={aggregate}
              onChange={(change) => update(index, change)}
              onRemove={
                aggregates.length > 1
                  ? () => setAggregates((current) => current.filter((_, i) => i !== index))
                  : undefined
              }
            />
          ))}
          {aggregates.length < MAX_AGGREGATES ? (
            <button
              type="button"
              className="button step-form-more"
              onClick={() =>
                setAggregates((current) => [...current, { key: newId(), op: "sum", columnId: "" }])
              }
            >
              Add a calculation
            </button>
          ) : null}
        </>
      )}
    </StepFormFrame>
  );
}

function AggregateFields({
  index,
  columns,
  draft,
  onChange,
  onRemove,
}: {
  index: number;
  columns: readonly TableColumn[];
  draft: AggregateDraft;
  onChange: (change: Partial<AggregateDraft>) => void;
  onRemove: (() => void) | undefined;
}) {
  const opId = useId();
  const number = index + 1;
  return (
    <div className="step-form-group">
      <div className="field">
        <label className="field-label" htmlFor={opId}>
          {`Calculation ${number}`}
        </label>
        <select
          id={opId}
          className="field-input"
          value={draft.op}
          onChange={(event) => onChange({ op: event.target.value as AggregateDraft["op"] })}
        >
          {AGGREGATE_OPS.map((op) => (
            <option key={op} value={op}>
              {AGGREGATE_LABELS[op]}
            </option>
          ))}
        </select>
      </div>
      <ColumnSelect
        label={`Of column ${number}`}
        columns={columns}
        value={draft.op === "count" ? draft.columnId : (pick(columns, draft.columnId)?.id ?? "")}
        onChange={(columnId) => onChange({ columnId })}
        extra={draft.op === "count" ? <option value="">Rows</option> : undefined}
      />
      {onRemove === undefined ? null : (
        <button type="button" className="button" onClick={onRemove}>
          {`Remove calculation ${number}`}
        </button>
      )}
    </div>
  );
}

function DateBucketForm({ columns, disabled, onAdd }: FormProps) {
  const dates = columns.filter((column) => column.type === "date");
  const [columnId, setColumnId] = useState("");
  const [unit, setUnit] = useState<(typeof DATE_BUCKET_UNITS)[number]>("week");
  const unitId = useId();
  const column = pick(dates.length > 0 ? dates : columns, columnId);
  return (
    <StepFormFrame
      disabled={disabled}
      onAdd={onAdd}
      build={() =>
        column === undefined
          ? { message: "Choose a column." }
          : { type: "dateBucket", id: newId(), columnId: column.id, unit }
      }
      onAdded={() => undefined}
    >
      {() => (
        <>
          <ColumnSelect
            label="Date column"
            columns={dates.length > 0 ? dates : columns}
            value={column?.id ?? ""}
            onChange={setColumnId}
          />
          <div className="field">
            <label className="field-label" htmlFor={unitId}>
              Bucket
            </label>
            <select
              id={unitId}
              className="field-input"
              value={unit}
              onChange={(event) => setUnit(event.target.value as typeof unit)}
            >
              <option value="day">Day</option>
              <option value="week">Week (starting Monday)</option>
              <option value="month">Month</option>
            </select>
          </div>
        </>
      )}
    </StepFormFrame>
  );
}

const FORMS: Record<PipelineStep["type"], (props: FormProps) => ReactNode> = {
  filter: FilterForm,
  sort: SortForm,
  rename: RenameForm,
  cast: CastForm,
  computed: ComputedForm,
  groupBy: GroupByForm,
  dateBucket: DateBucketForm,
};

/** Adds a step of the chosen kind to the end of the dataset's steps. */
export function AddStepPanel({
  columns,
  disabled,
  blockedReason,
  onAdd,
}: {
  columns: readonly TableColumn[];
  disabled: boolean;
  /** Why steps cannot be added now (an earlier step cannot run), shown instead of the form. */
  blockedReason: string | null;
  onAdd: AddStep;
}) {
  const [type, setType] = useState<PipelineStep["type"]>("filter");
  const typeId = useId();
  const headingId = useId();
  const Form = FORMS[type];
  return (
    <section className="step-add" aria-labelledby={headingId}>
      <h3 id={headingId} className="panel-title">
        Add a step
      </h3>
      {blockedReason !== null ? (
        <p className="meta">{blockedReason}</p>
      ) : (
        <>
          <div className="field">
            <label className="field-label" htmlFor={typeId}>
              Step
            </label>
            <select
              id={typeId}
              className="field-input"
              value={type}
              onChange={(event) => setType(event.target.value as PipelineStep["type"])}
            >
              {PIPELINE_STEP_TYPES.map((value) => (
                <option key={value} value={value}>
                  {STEP_TYPE_LABELS[value]}
                </option>
              ))}
            </select>
          </div>
          <Form key={type} columns={columns} disabled={disabled} onAdd={onAdd} />
        </>
      )}
    </section>
  );
}
