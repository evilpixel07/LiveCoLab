import {
  AGGREGATES,
  COLOR_SCHEMES,
  HEATMAP_SCALES,
  MAX_Y_COLUMNS,
  axisLabelSchema,
  type DatasetColumn,
  type SetFieldPath,
} from "@livecolab/shared";
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { AlertIcon } from "../components/icons";
import { ViewOnlyBadge } from "../components/states";
import type { MissingMapping } from "../render/common";
import { CommitInput } from "./CommitInput";
import { savedComparison } from "./comparison";
import {
  AGGREGATE_LABELS,
  COLOR_SCHEME_LABELS,
  MISSING_FIELD,
  MISSING_TEXT,
  SCALE_LABELS,
  configValues,
  visibleFields,
  type ConfigValues,
  type ConfigureField,
  type ConfigureGroup,
} from "./configure";
import type { ChartState } from "./store";

type SetField = (target: SetFieldPath, value: unknown) => string | null;

/** A labeled field with an optional prompt for a mapping the chart still needs. */
function Field({
  id,
  label,
  prompt,
  children,
}: {
  id: string;
  label: string;
  prompt: string | null;
  children: (describedBy: string | undefined) => ReactNode;
}) {
  const promptId = `${id}-prompt`;
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {children(prompt === null ? undefined : promptId)}
      {prompt === null ? null : (
        <span className="field-error meta" id={promptId}>
          <AlertIcon small />
          {prompt}
        </span>
      )}
    </div>
  );
}

function ColumnSelect({
  id,
  value,
  columns,
  empty,
  disabled,
  describedBy,
  onChange,
}: {
  id: string;
  value: string | null;
  columns: readonly DatasetColumn[];
  empty: string;
  disabled: boolean;
  describedBy: string | undefined;
  onChange: (value: string | null) => void;
}) {
  const known = columns.some((column) => column.id === value);
  return (
    <select
      id={id}
      className="field-input"
      value={known ? (value ?? "") : ""}
      disabled={disabled}
      aria-describedby={describedBy}
      aria-invalid={describedBy === undefined ? undefined : true}
      onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
    >
      <option value="">{empty}</option>
      {columns.map((column) => (
        <option key={column.id} value={column.id}>
          {column.type === "number" ? `${column.name} (number)` : column.name}
        </option>
      ))}
    </select>
  );
}

/**
 * The Configure inspector (RTV-01, RTV-02): the settings the chart's type has, grouped under
 * Data, Axes, and Appearance. Each change is one `setField` operation. A mapping the chart
 * still needs is asked for next to its field. View-only users see the settings disabled.
 */
export function ConfigurePanel({
  chart,
  columns,
  missing,
  editable,
  viewOnly,
  onEdit,
}: {
  chart: ChartState;
  /** The columns to map: the dataset's after its transformation steps. */
  columns: readonly DatasetColumn[];
  /** The mappings the chart needs before it can be drawn. */
  missing: readonly MissingMapping[];
  editable: boolean;
  viewOnly: boolean;
  onEdit: SetField;
}) {
  const prefix = useId();
  const [error, setError] = useState<string | null>(null);
  const values = configValues(chart.config);
  const fields = visibleFields(chart.type, values);
  const disabled = !editable;
  const joinId = savedComparison(chart.config)?.joinColumnId ?? values.x;
  const matchName =
    joinId === values.x ? null : (columns.find(({ id }) => id === joinId)?.name ?? null);

  const set: SetField = (target, value) => {
    const result = onEdit(target, value);
    setError(result);
    return result;
  };

  function prompt(field: ConfigureField): string | null {
    const need = missing.find((mapping) => MISSING_FIELD[mapping] === field);
    return need === undefined ? null : `Choose ${MISSING_TEXT[need]} to draw this chart.`;
  }

  function render(field: ConfigureField, values: ConfigValues): ReactNode {
    const id = `${prefix}-${field}`;
    switch (field) {
      case "x":
        return [
          <Field key={field} id={id} label="X field" prompt={prompt(field)}>
            {(describedBy) => (
              <ColumnSelect
                id={id}
                value={values.x}
                columns={columns}
                empty="Choose a field"
                disabled={disabled}
                describedBy={describedBy}
                onChange={(value) => set("encoding.x", value)}
              />
            )}
          </Field>,
          matchName === null ? null : (
            <p key="match" className="meta configure-note">
              {`While comparing, the x axis shows the match field, ${matchName}.`}
            </p>
          ),
        ];
      case "category":
        return (
          <Field key={field} id={id} label="Y field" prompt={prompt(field)}>
            {(describedBy) => (
              <ColumnSelect
                id={id}
                value={values.y[0] ?? null}
                columns={columns}
                empty="Choose a field"
                disabled={disabled}
                describedBy={describedBy}
                onChange={(value) => set("encoding.y", value === null ? [] : [value])}
              />
            )}
          </Field>
        );
      case "value":
        return (
          <Field key={field} id={id} label="Value field" prompt={prompt(field)}>
            {(describedBy) => (
              <ColumnSelect
                id={id}
                value={values.value}
                columns={columns}
                empty="Choose a field"
                disabled={disabled}
                describedBy={describedBy}
                onChange={(value) => set("encoding.value", value)}
              />
            )}
          </Field>
        );
      case "series":
        return (
          <Field key={field} id={id} label="Series" prompt={prompt(field)}>
            {(describedBy) => (
              <ColumnSelect
                id={id}
                value={values.series}
                columns={columns}
                empty="None"
                disabled={disabled}
                describedBy={describedBy}
                onChange={(value) => set("encoding.series", value)}
              />
            )}
          </Field>
        );
      case "y": {
        const need = prompt(field);
        const full = values.y.length >= MAX_Y_COLUMNS;
        return (
          <fieldset
            key={field}
            className="field configure-choices"
            aria-describedby={need === null ? undefined : `${id}-prompt`}
          >
            <legend className="field-label">Y fields</legend>
            {columns.map((column) => {
              const checked = values.y.includes(column.id);
              // Only numbers can be plotted; a mapped text column stays listed so it can be
              // cleared after a type switch.
              const unavailable = !checked && (column.type !== "number" || full);
              return (
                <label key={column.id} className="configure-choice">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || unavailable}
                    onChange={() =>
                      set(
                        "encoding.y",
                        checked
                          ? values.y.filter((y) => y !== column.id)
                          : [...values.y, column.id],
                      )
                    }
                  />
                  {column.type === "number" ? column.name : `${column.name} (text)`}
                </label>
              );
            })}
            {need === null ? null : (
              <span className="field-error meta" id={`${id}-prompt`}>
                <AlertIcon small />
                {need}
              </span>
            )}
          </fieldset>
        );
      }
      case "aggregate":
        return (
          <Field key={field} id={id} label="Aggregation" prompt={null}>
            {() => (
              <select
                id={id}
                className="field-input"
                value={values.aggregate}
                disabled={disabled}
                onChange={(event) => set("encoding.aggregate", event.target.value)}
              >
                {AGGREGATES.map((value) => (
                  <option key={value} value={value}>
                    {AGGREGATE_LABELS[value]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        );
      case "xLabel":
      case "yLabel": {
        const axis = field === "xLabel" ? "x" : "y";
        return (
          <Field key={field} id={id} label={`${axis.toUpperCase()} axis label`} prompt={null}>
            {() => (
              <CommitInput
                id={id}
                className="field-input"
                value={values[field]}
                disabled={disabled}
                maxLength={80}
                onCommit={(draft) => {
                  const parsed = axisLabelSchema.safeParse(draft.trim());
                  if (!parsed.success) return "Use at most 80 characters.";
                  return set(`axes.${axis}.label`, parsed.data);
                }}
              />
            )}
          </Field>
        );
      }
      case "colorScheme":
        return (
          <Field key={field} id={id} label="Color scheme" prompt={null}>
            {() => (
              <select
                id={id}
                className="field-input"
                value={values.colorScheme}
                disabled={disabled}
                onChange={(event) => set("colorScheme", event.target.value)}
              >
                {COLOR_SCHEMES.map((value) => (
                  <option key={value} value={value}>
                    {COLOR_SCHEME_LABELS[value]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        );
      case "legend":
      case "stacked": {
        const checked = field === "legend" ? values.legend : values.stacked;
        return (
          <label key={field} className="configure-choice">
            <input
              type="checkbox"
              checked={checked}
              disabled={disabled}
              onChange={() => set(field === "legend" ? "legend.visible" : "bar.stacked", !checked)}
            />
            {field === "legend" ? "Show legend" : "Stack bars"}
          </label>
        );
      }
      case "scale":
        return (
          <Field key={field} id={id} label="Color scale" prompt={null}>
            {() => (
              <select
                id={id}
                className="field-input"
                value={values.scale}
                disabled={disabled}
                onChange={(event) => set("heatmap.scale", event.target.value)}
              >
                {HEATMAP_SCALES.map((value) => (
                  <option key={value} value={value}>
                    {SCALE_LABELS[value]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        );
      case "midpoint":
        return (
          <Field key={field} id={id} label="Midpoint" prompt={null}>
            {() => (
              <>
                <CommitInput
                  id={id}
                  className="field-input tabular-nums"
                  value={values.midpoint === null ? "" : String(values.midpoint)}
                  disabled={disabled}
                  numeric
                  describedBy={`${id}-hint`}
                  onCommit={(draft) => {
                    const trimmed = draft.trim();
                    if (trimmed === "") return set("heatmap.midpoint", null);
                    const number = Number(trimmed);
                    if (!Number.isFinite(number)) return "Enter a number.";
                    return set("heatmap.midpoint", number);
                  }}
                />
                <span className="meta" id={`${id}-hint`}>
                  The value at the center of the scale. Empty means 0.
                </span>
              </>
            )}
          </Field>
        );
    }
  }

  return (
    <div className="configure">
      {viewOnly ? (
        <div className="configure-view-only">
          <ViewOnlyBadge />
          <p className="meta">You can see this chart’s settings but not change them.</p>
        </div>
      ) : null}
      {error === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      {(Object.keys(fields) as ConfigureGroup[]).map((group) => (
        <section key={group} className="configure-group" aria-labelledby={`${prefix}-${group}`}>
          <h3 className="configure-heading" id={`${prefix}-${group}`}>
            {group}
          </h3>
          {fields[group].map((field) => render(field, values))}
        </section>
      ))}
    </div>
  );
}
