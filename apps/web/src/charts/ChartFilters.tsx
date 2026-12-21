import { MAX_SHARED_FILTERS, type DatasetColumn, type FilterCondition } from "@livecolab/shared";
import { useMemo, useRef, useState } from "react";
import { AlertIcon, CloseIcon } from "../components/icons";
import { describeStep } from "../datasets/steps";
import type { ChartData } from "../render/common";
import { valueText } from "../render/explore";
import { configValues } from "./configure";
import {
  applyForEveryone,
  choiceCondition,
  columnValues,
  filterProblem,
  rangeCondition,
  rangeStops,
  rangeThumbs,
  withFilter,
} from "./filters";
import { ValuePicker } from "./ValuePicker";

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
 * The editor's own filters stay until that is saved, so they can be reviewed and applied again
 * when someone else changed the shared ones first.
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
  saving,
  error,
  onError,
  onMine,
  onApply,
  onRemoveShared,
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
  /** Shared filters are being saved; they cannot be changed again until then. */
  saving: boolean;
  /** Why the shared filters were not saved. */
  error: string | null;
  onError: (error: string | null) => void;
  onMine: (filters: FilterCondition[]) => void;
  /** Saves `next` for everyone; `applied` leave "My view" once it is saved. */
  onApply: (next: FilterCondition[], applied: readonly FilterCondition[]) => void;
  onRemoveShared: (index: number) => void;
}) {
  const region = useRef<HTMLElement>(null);
  const [rangeId, setRangeId] = useState<string | null>(null);
  const [choiceId, setChoiceId] = useState<string | null>(null);

  const { x, y, series, value } = configValues(config);
  /** The chosen column, or the first one the chart uses, or any. */
  const pick = (from: readonly DatasetColumn[], ids: readonly (string | null)[]) =>
    ids.flatMap((id) => from.find((column) => column.id === id) ?? [])[0] ?? from[0];
  const ranges = columns.filter(isRange);
  const choices = columns.filter((column) => !isRange(column));
  const rangeColumn = pick(ranges, [rangeId, x, ...y, value]);
  const choiceColumn = pick(choices, [choiceId, series, x, ...y]);
  const choiceKey = choiceColumn?.id;
  const values = useMemo(
    () => (choiceKey === undefined ? [] : columnValues(rows, choiceKey)),
    [rows, choiceKey],
  );
  const mineOn = (column: DatasetColumn) => mine.find((filter) => filter.columnId === column.id);

  const set = (column: DatasetColumn, next: FilterCondition | null) => {
    change(withFilter(mine, column.id, next));
  };
  const change = (next: FilterCondition[]) => {
    onError(null);
    onMine(next);
  };
  // One whose column is gone stays in "My view" and is not applied for everyone.
  const working = mine.filter((filter) => filterProblem(columns, filter) === null);
  const canApply = working.length > 0 && editable && !saving;
  const apply = () => {
    const next = applyForEveryone(columns, shared, working);
    const over = next.length - MAX_SHARED_FILTERS;
    if (over > 0) {
      onError(
        `A chart holds at most ${MAX_SHARED_FILTERS} filters for everyone, and this would make ${next.length}. Nothing was applied. Remove at least ${over} from My view or from the filters for everyone, then apply again.`,
      );
      return;
    }
    onApply(next, working);
  };

  let choice = null;
  if (choiceColumn !== undefined) {
    const filter = mineOn(choiceColumn);
    choice = (
      <div className="chart-filter" role="group" aria-label="Value filter, only in your view">
        <ColumnChoice
          label="Filter by"
          columns={choices}
          value={choiceColumn.id}
          onChange={setChoiceId}
        />
        <ValuePicker
          key={choiceColumn.id}
          label={`${choiceColumn.name} value`}
          values={values}
          selected={filter === undefined ? undefined : filter.op === "eq" ? filter.value : null}
          onChange={(value) =>
            set(choiceColumn, value === undefined ? null : choiceCondition(choiceColumn.id, value))
          }
        />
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
              aria-disabled={canApply ? undefined : true}
              onClick={() => {
                if (canApply) apply();
              }}
            >
              {saving ? "Saving for everyone…" : "Apply for everyone"}
            </button>
          ) : null}
          <button
            type="button"
            className="button"
            aria-disabled={mine.length === 0 ? true : undefined}
            onClick={() => {
              if (mine.length > 0) change([]);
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
        disabled={!editable || saving}
        onRemove={
          canEdit
            ? (index) => {
                onRemoveShared(index);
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
          change(mine.filter((_, at) => at !== index));
          region.current?.focus();
        }}
      />
      <p className="meta chart-filter-note" aria-live="polite">
        {filtered
          ? `The chart shows ${counts.shown.toLocaleString()} of ${counts.all.toLocaleString()} rows. The data grid at the bottom lists them all.`
          : canEdit
            ? "Filters change only your view until you apply them for everyone."
            : "Filters change only your view."}
      </p>
    </section>
  );
}
