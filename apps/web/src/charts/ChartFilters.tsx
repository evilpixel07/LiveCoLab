import {
  MAX_SHARED_FILTERS,
  type CellValue,
  type DatasetColumn,
  type FilterCondition,
} from "@livecolab/shared";
import { useId, useRef, useState } from "react";
import { AlertIcon, CloseIcon } from "../components/icons";
import { describeStep } from "../datasets/steps";
import { BLANK_LABEL, type ChartData } from "../render/common";
import { valueText } from "../render/explore";
import { configValues } from "./configure";
import {
  applyForEveryone,
  choiceCondition,
  filterChoices,
  filterProblem,
  rangeCondition,
  rangeStops,
  rangeThumbs,
  withFilter,
} from "./filters";

type SetFilters = (filters: FilterCondition[]) => void;

/** One slider with two thumbs over a column's values in order, so each step is a real value. */
function RangeSlider({
  column,
  rows,
  filter,
  onFilter,
}: {
  column: DatasetColumn;
  rows: ChartData["rows"];
  filter: FilterCondition | undefined;
  onFilter: (next: FilterCondition | null) => void;
}) {
  const stops = rangeStops(rows, column);
  const last = Math.max(0, stops.length - 1);
  const [low, high] = rangeThumbs(stops, filter);
  const text = (index: number) => {
    const stop = stops[index];
    if (stop === undefined) return "no values";
    return typeof stop === "number"
      ? valueText({ name: column.name, value: stop, unit: column.unit })
      : stop;
  };
  const thumb = (end: "from" | "to") => {
    const index = end === "from" ? low : high;
    return (
      <input
        type="range"
        // Where both thumbs meet, the one that can still move away is on top.
        className={(end === "from") === low > last / 2 ? "range-thumb-top" : undefined}
        min={0}
        max={last}
        step={1}
        value={index}
        disabled={stops.length < 2}
        aria-label={`${column.name} ${end}`}
        aria-valuetext={text(index)}
        onChange={(event) => {
          const next = Number(event.target.value);
          onFilter(
            rangeCondition(
              column.id,
              stops,
              end === "from" ? [Math.min(next, high), high] : [low, Math.max(next, low)],
            ),
          );
        }}
      />
    );
  };
  const percent = (index: number) => (last === 0 ? 0 : (index / last) * 100);
  return (
    <>
      <div className="range-slider">
        <div className="range-track">
          <div
            className="range-fill"
            style={{ left: `${percent(low)}%`, right: `${100 - percent(last === 0 ? 0 : high)}%` }}
          />
        </div>
        {thumb("from")}
        {thumb("to")}
      </div>
      <span className="range-text tabular-nums">
        {low === high ? text(low) : `${text(low)} – ${text(high)}`}
      </span>
    </>
  );
}

function ColumnChoice({
  label,
  columns,
  value,
  onChange,
}: {
  label: string;
  columns: readonly DatasetColumn[];
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <label className="chart-filter-field">
      <span className="field-label">{label}</span>
      <select
        className="field-input"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {columns.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Filters as chips; with `onRemove`, each has a remove button. */
function FilterChips({
  label,
  kind,
  columns,
  filters,
  disabled = false,
  onRemove,
}: {
  label: string;
  kind: string;
  columns: readonly DatasetColumn[];
  filters: readonly FilterCondition[];
  disabled?: boolean;
  onRemove: ((index: number) => void) | null;
}) {
  if (filters.length === 0) return null;
  return (
    <ul className="step-chips" aria-label={label}>
      {filters.map((condition, index) => {
        const text = describeStep({ type: "filter", id: "", condition }, columns);
        const problem = filterProblem(columns, condition);
        return (
          <li
            key={`${index} ${text}`}
            className={problem === null ? "step-chip" : "step-chip step-chip-failed"}
          >
            <span className="step-chip-kind">{kind}</span>
            <span className="step-chip-text">{text}</span>
            {problem === null ? null : (
              <span className="step-chip-error">
                <AlertIcon small />
                {problem}
              </span>
            )}
            {onRemove === null ? null : (
              <button
                type="button"
                className="step-chip-remove"
                aria-label={`Remove ${kind === "Everyone" ? "filter for everyone" : "my filter"}: ${text}`}
                aria-disabled={disabled || undefined}
                onClick={() => {
                  if (!disabled) onRemove(index);
                }}
              >
                <CloseIcon small />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const isRange = ({ type }: DatasetColumn) => type === "number" || type === "date";

/**
 * The chart's filters (EXP-03). The slider and the drop-down change "My view", which stays in
 * this page: nothing is sent or stored. An editor can make it the shared filter of the chart
 * with "Apply for everyone", one `setField` operation; everyone sees shared filters as chips.
 */
export function ChartFilters({
  config,
  columns,
  rows,
  shared,
  mine,
  counts,
  canEdit,
  editable,
  onMine,
  onShared,
}: {
  config: Readonly<Record<string, unknown>>;
  columns: readonly DatasetColumn[];
  /** The rows the shared filters let through: what the controls can choose from. */
  rows: ChartData["rows"];
  shared: readonly FilterCondition[];
  mine: readonly FilterCondition[];
  /** Rows in the chart, and before any filter. */
  counts: { shown: number; all: number };
  canEdit: boolean;
  editable: boolean;
  onMine: SetFilters;
  /** Saves the shared filters; gives the reason when they cannot be saved. */
  onShared: (filters: FilterCondition[]) => string | null;
}) {
  const region = useRef<HTMLElement>(null);
  const valueId = useId();
  const [rangeId, setRangeId] = useState<string | null>(null);
  const [choiceId, setChoiceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { x, y, series, value } = configValues(config);
  /** The chosen column, or the first one the chart uses, or any. */
  const pick = (from: readonly DatasetColumn[], ids: readonly (string | null)[]) =>
    ids.flatMap((id) => from.find((column) => column.id === id) ?? [])[0] ?? from[0];
  const ranges = columns.filter(isRange);
  const choices = columns.filter((column) => !isRange(column));
  const rangeColumn = pick(ranges, [rangeId, x, ...y, value]);
  const choiceColumn = pick(choices, [choiceId, series, x, ...y]);
  const mineOn = (column: DatasetColumn) => mine.find((filter) => filter.columnId === column.id);

  const set = (column: DatasetColumn, next: FilterCondition | null) => {
    setError(null);
    onMine(withFilter(mine, column.id, next));
  };
  const save = (next: FilterCondition[] | null): boolean => {
    const problem =
      next === null
        ? `A chart has at most ${MAX_SHARED_FILTERS} filters for everyone. Remove one first.`
        : onShared(next);
    setError(problem);
    return problem === null;
  };

  let choice = null;
  if (choiceColumn !== undefined) {
    const { values, more } = filterChoices(rows, choiceColumn.id);
    const filter = mineOn(choiceColumn);
    const current: CellValue | undefined =
      filter === undefined ? undefined : filter.op === "eq" ? filter.value : null;
    // The chosen value stays listed when a live update removed its last row.
    const listed =
      current === undefined || values.includes(current) ? values : [current, ...values];
    choice = (
      <div className="chart-filter" role="group" aria-label="Value filter, only in your view">
        <ColumnChoice
          label="Filter by"
          columns={choices}
          value={choiceColumn.id}
          onChange={setChoiceId}
        />
        <select
          id={valueId}
          className="field-input"
          aria-label={`${choiceColumn.name} value`}
          value={current === undefined ? "" : JSON.stringify(current)}
          onChange={(event) =>
            set(
              choiceColumn,
              event.target.value === ""
                ? null
                : choiceCondition(choiceColumn.id, JSON.parse(event.target.value) as CellValue),
            )
          }
        >
          <option value="">All values</option>
          {listed.map((each) => (
            <option key={JSON.stringify(each)} value={JSON.stringify(each)}>
              {each === null || each === "" ? BLANK_LABEL : String(each)}
            </option>
          ))}
          {more > 0 ? <option disabled>{`${more.toLocaleString()} more not listed`}</option> : null}
        </select>
      </div>
    );
  }
  if (rangeColumn === undefined && choice === null) return null;

  const filtered = shared.length + mine.length > 0;
  return (
    <section ref={region} className="chart-filters" aria-label="Filters" tabIndex={-1}>
      <div className="chart-filter-row">
        {rangeColumn === undefined ? null : (
          <div className="chart-filter" role="group" aria-label="Range filter, only in your view">
            <ColumnChoice
              label="Range of"
              columns={ranges}
              value={rangeColumn.id}
              onChange={setRangeId}
            />
            <RangeSlider
              column={rangeColumn}
              rows={rows}
              filter={mineOn(rangeColumn)}
              onFilter={(next) => set(rangeColumn, next)}
            />
          </div>
        )}
        {choice}
        <div className="chart-filter-actions">
          {canEdit ? (
            <button
              type="button"
              className="button"
              aria-disabled={mine.length === 0 || !editable ? true : undefined}
              onClick={() => {
                if (mine.length === 0 || !editable) return;
                if (save(applyForEveryone(shared, mine))) onMine([]);
              }}
            >
              Apply for everyone
            </button>
          ) : null}
          <button
            type="button"
            className="button"
            aria-disabled={mine.length === 0 ? true : undefined}
            onClick={() => {
              if (mine.length > 0) onMine([]);
            }}
          >
            Clear my filters
          </button>
        </div>
      </div>
      {error === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      <FilterChips
        label="Filters for everyone"
        kind="Everyone"
        columns={columns}
        filters={shared}
        disabled={!editable}
        onRemove={
          canEdit
            ? (index) => {
                save(shared.filter((_, at) => at !== index));
                region.current?.focus();
              }
            : null
        }
      />
      <FilterChips
        label="My view filters"
        kind="My view"
        columns={columns}
        filters={mine}
        onRemove={(index) => {
          onMine(mine.filter((_, at) => at !== index));
          region.current?.focus();
        }}
      />
      <p className="meta chart-filter-note" aria-live="polite">
        {filtered
          ? `The chart shows ${counts.shown.toLocaleString()} of ${counts.all.toLocaleString()} rows. The table below lists them all.`
          : canEdit
            ? "Filters change only your view until you apply them for everyone."
            : "Filters change only your view."}
      </p>
    </section>
  );
}
