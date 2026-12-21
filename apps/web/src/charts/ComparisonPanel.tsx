import {
  checkPipeline,
  datasetResponseSchema,
  MAX_Y_COLUMNS,
  type Comparison,
  type DatasetColumn,
  type DatasetSummary,
} from "@livecolab/shared";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { AlertIcon } from "../components/icons";
import type { ColorScales } from "../render/common";
import { datasetPath, datasetsPath, parseDatasets } from "../datasets/api";
import { getJson } from "../lib/api";
import {
  LAYOUT_LABELS,
  categoryNeeds,
  comparisonOf,
  draftOf,
  joinChoices,
  suggestDraft,
  suggestJoin,
  type ComparisonDraft,
} from "./comparison";
import type { ComparisonView } from "./comparisonStore";
import { configValues } from "./configure";
import type { ChartState, EditOutcome } from "./store";

/** Saves the comparison against the revision the editor reviewed; why it could not be sent. */
export type SaveComparison = (
  comparison: Comparison | null,
  reviewed: number,
  onOutcome: (outcome: EditOutcome) => void,
) => string | null;

/** What the drawing found about the comparison it shows. */
export interface ComparedState {
  /** Values of the match fields that both datasets have, and that only one has. */
  counts: { both: number; onlyMain: number; onlyOther: number };
  names: readonly [own: string, other: string];
  /** Some filters are on other fields, so they narrow only the chart's own dataset. */
  ownFiltersOnly: boolean;
  /** Two heatmaps: whether they share one color scale. */
  colorScales?: ColorScales;
}

/** Whether the same color means the same value in both heatmaps, in words (D52). */
function scalesText({ colorScales, names }: ComparedState): string | null {
  if (colorScales === undefined) return null;
  const [own, other] = colorScales.measures;
  return colorScales.shared
    ? `Both heatmaps use one color scale for ${own}, so the same color means the same value.`
    : `The heatmaps show different measures, ${own} in ${names[0]} and ${other} in ${names[1]}, so each has its own color scale, labeled under it.`;
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="notice-warning" role="status">
      <AlertIcon />
      {children}
    </div>
  );
}

const values = (count: number) => `${count.toLocaleString()} ${count === 1 ? "value" : "values"}`;

/** How the two datasets match, in words. */
function matchText({ counts, names }: ComparedState): string {
  const { both, onlyMain, onlyOther } = counts;
  // Nothing to match, for example because of a filter, is not a wrong choice of fields.
  if (both + onlyMain === 0) return `${names[0]} has no rows to show.`;
  if (both + onlyOther === 0) return `${names[1]} has no rows to show.`;
  if (both === 0) {
    return "No values match, so nothing lines up. Check the match fields.";
  }
  const alone = [
    ...(onlyMain > 0 ? [`${values(onlyMain)} only in ${names[0]}`] : []),
    ...(onlyOther > 0 ? [`${values(onlyOther)} only in ${names[1]}`] : []),
  ];
  return alone.length === 0
    ? `All ${values(both)} match.`
    : `${values(both)} ${both === 1 ? "matches" : "match"}; ${alone.join(" and ")}, shown with a gap.`;
}

/**
 * What everyone sees about a saved comparison: the two datasets, how they match, and why it is
 * not drawn when it cannot be.
 */
export function ComparisonSummary({
  chart,
  columns,
  saved,
  view,
  compared,
  problem,
  canEdit,
  onRetry,
}: {
  chart: ChartState;
  /** The viewer may change the comparison, so a broken one prompts them to. */
  canEdit: boolean;
  columns: readonly DatasetColumn[];
  saved: Comparison;
  view: ComparisonView;
  /** Null while it is not drawn. */
  compared: ComparedState | null;
  /** Why the saved fields do not fit the data as it is now. */
  problem: string | null;
  onRetry: () => void;
}) {
  if (view.status === "unavailable") {
    return (
      <Notice>
        <p>
          This chart compares with a dataset that isn’t available to you, so the comparison is
          hidden.
        </p>
      </Notice>
    );
  }
  const data = "data" in view ? view.data : null;
  const failed =
    view.status === "failed" ? (
      <Notice>
        <p>
          {data === null
            ? "The comparison data could not be loaded."
            : "The comparison data could not be updated, so it may be out of date."}
        </p>
        <button type="button" className="button" onClick={onRetry}>
          Try again
        </button>
      </Notice>
    ) : null;
  if (data === null) {
    return (
      failed ?? (
        <p className="meta" role="status">
          Loading the comparison…
        </p>
      )
    );
  }
  const name = (from: readonly DatasetColumn[], id: string) =>
    from.find((column) => column.id === id)?.name ?? "a field that is gone";
  const path = `/w/${encodeURIComponent(chart.workspaceId)}/datasets?${new URLSearchParams({ dataset: data.datasetId }).toString()}`;
  return (
    <>
      <p className="comparison-text">
        Compared with <Link to={path}>{data.name}</Link>
        {data.output.ok
          ? `, matching ${name(columns, saved.joinColumnId)} with ${name(data.output.columns, saved.comparisonJoinColumnId)}. ${LAYOUT_LABELS[saved.layout]}.`
          : "."}
      </p>
      {failed}
      {data.output.ok ? null : (
        <Notice>
          <p>{`The comparison is hidden because that dataset’s steps cannot run. ${data.output.error.message}`}</p>
        </Notice>
      )}
      {problem === null ? null : (
        <Notice>
          <p>
            {`The comparison is hidden because its fields no longer fit. ${problem}`}
            {canEdit ? " Use Edit comparison to choose them." : ""}
          </p>
        </Notice>
      )}
      {compared === null ? null : (
        <p className="meta comparison-text" aria-live="polite">
          {matchText(compared)}
          {compared.ownFiltersOnly
            ? ` Filters on other fields narrow only ${compared.names[0]}.`
            : ""}
        </p>
      )}
      {compared === null || scalesText(compared) === null ? null : (
        <p className="meta comparison-text">{scalesText(compared)}</p>
      )}
    </>
  );
}

function SelectField({
  label,
  value,
  empty,
  options,
  prompt = null,
  onChange,
}: {
  label: string;
  value: string | null;
  empty?: string;
  options: readonly { id: string; name: string }[];
  /** What the editor still has to choose here, if anything. */
  prompt?: string | null;
  onChange: (id: string) => void;
}) {
  const id = useId();
  const known = options.some((option) => option.id === value);
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="field-input"
        value={known ? (value ?? "") : ""}
        aria-invalid={prompt === null ? undefined : true}
        aria-describedby={prompt === null ? undefined : `${id}-prompt`}
        onChange={(event) => onChange(event.target.value)}
      >
        {known && empty === undefined ? null : (
          <option value="" disabled={known}>
            {empty ?? "Choose a field"}
          </option>
        )}
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
      {prompt === null ? null : (
        <span className="field-error meta" id={`${id}-prompt`}>
          {prompt}
        </span>
      )}
    </div>
  );
}

/** A dataset's columns after its steps, which are what a chart can use. */
async function loadColumns(datasetId: string): Promise<DatasetColumn[] | null> {
  const { status, body } = await getJson(datasetPath(datasetId));
  const dataset = datasetResponseSchema.safeParse(body).data?.dataset;
  if (status !== 200 || dataset === undefined) return null;
  const check = checkPipeline(dataset.columns, dataset.pipeline);
  return check.ok ? check.columns : null;
}

const NOT_SAVED =
  "Another editor changed the comparison first, so yours was not saved. The latest one is shown above, and your choices are still here. Review them, then save again.";
const NOT_STOPPED =
  "Another editor changed the comparison first, so it was not removed. The latest one is shown above.";

/**
 * An editor's choices for the comparison. Nothing is shared until they are saved, as one setting
 * and against the version that was there when they were opened; when someone else changed it
 * since, they stay here to be reviewed and saved again (D51).
 */
export function ComparisonForm({
  chart,
  columns,
  saved,
  revision,
  saving,
  editable,
  onSave,
  onClose,
}: {
  chart: ChartState;
  /** The chart's own columns, after its dataset's steps. */
  columns: readonly DatasetColumn[];
  saved: Comparison | null;
  /** The chart revision on screen. */
  revision: number;
  saving: boolean;
  editable: boolean;
  onSave: SaveComparison;
  onClose: () => void;
}) {
  const { type, workspaceId, datasetId: ownId } = chart;
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const [base, setBase] = useState(revision);
  const [datasets, setDatasets] = useState<DatasetSummary[] | null>(null);
  const [draft, setDraft] = useState<ComparisonDraft | null>(() =>
    saved === null ? null : draftOf(saved),
  );
  const [other, setOther] = useState<{ id: string; columns: DatasetColumn[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The dataset asked for last; an answer for an earlier one is dropped.
  const asked = useRef<string | null>(null);

  useEffect(() => heading.current?.focus(), []);

  const open = async (datasetId: string, suggest: boolean) => {
    asked.current = datasetId;
    const loaded = await loadColumns(datasetId).catch(() => null);
    if (asked.current !== datasetId) return;
    if (loaded === null) {
      setError("The fields of that dataset could not be read. Choose another, or try again.");
      return;
    }
    setOther({ id: datasetId, columns: loaded });
    if (suggest) {
      const encoding = configValues(chart.config);
      setDraft(suggestDraft(type, encoding, columns, { datasetId, columns: loaded }));
    }
  };
  const start = useRef(async () => {
    const { status, body } = await getJson(datasetsPath(workspaceId)).catch(() => ({
      status: 0,
      body: null,
    }));
    const found = status === 200 ? parseDatasets(body) : null;
    if (found === null) setError("The datasets could not be loaded. Close this and try again.");
    else setDatasets(found);
    if (saved !== null) await open(saved.datasetId, false);
  });
  useEffect(() => {
    void start.current();
    return () => {
      asked.current = null;
    };
  }, []);

  const change = (next: Partial<ComparisonDraft>) => {
    setError(null);
    setDraft((current) => (current === null ? null : { ...current, ...next }));
  };
  const submit = (comparison: Comparison | null, conflict: string) => {
    setError(
      onSave(comparison, comparison === null ? revision : base, (outcome) => {
        if (outcome.ok) {
          onClose();
          return;
        }
        setError(outcome.conflict ? conflict : outcome.message);
        setBase(outcome.revision);
      }),
    );
  };

  const choices = datasets?.filter(({ id }) => id !== ownId || id === draft?.datasetId) ?? [];
  const otherColumns = draft !== null && other?.id === draft.datasetId ? other.columns : null;
  const join = columns.find(({ id }) => id === draft?.join);
  const numbers = otherColumns?.filter(({ type: kind }) => kind === "number") ?? [];
  const heatmap = type === "heatmap";
  const ownY = columns.find(({ id }) => id === configValues(chart.config).y[0]);
  // A y field that was not found, or does not fit, is for the editor to choose (D52).
  const yPrompt =
    heatmap && draft !== null && otherColumns !== null
      ? categoryNeeds(draft.category, otherColumns, ownY)
      : null;
  const ready = draft !== null && otherColumns !== null && editable && !saving;
  return (
    <section className="comparison-form" aria-labelledby={headingId}>
      <h3 id={headingId} ref={heading} tabIndex={-1} className="field-label">
        Compare with another dataset
      </h3>
      {datasets !== null && choices.length === 0 ? (
        <p>This workspace has no other dataset. Import one on the Datasets screen first.</p>
      ) : (
        <div className="comparison-fields">
          <SelectField
            label="Dataset"
            value={draft?.datasetId ?? null}
            empty={datasets === null ? "Loading…" : "Choose a dataset"}
            options={choices}
            onChange={(datasetId) => {
              setError(null);
              setOther(null);
              setDraft({
                ...(draft ?? { layout: heatmap ? "side-by-side" : "overlay" }),
                datasetId,
                join: null,
                otherJoin: null,
                y: [],
                category: null,
              });
              void open(datasetId, true);
            }}
          />
          {draft === null || otherColumns === null ? null : (
            <>
              <SelectField
                label={`Match field in ${chart.datasetName}`}
                value={draft.join}
                options={type === "scatter" ? columns.filter((c) => c.type === "number") : columns}
                onChange={(id) =>
                  change({
                    join: id,
                    otherJoin: suggestJoin(
                      columns.find((column) => column.id === id),
                      otherColumns,
                    ),
                  })
                }
              />
              <SelectField
                label="Match field in the comparison"
                value={draft.otherJoin}
                {...(joinChoices(join, otherColumns).length === 0
                  ? { empty: "No field of the same type" }
                  : {})}
                options={joinChoices(join, otherColumns)}
                onChange={(id) => change({ otherJoin: id })}
              />
              {heatmap ? (
                <>
                  <SelectField
                    label="Comparison y field"
                    value={draft.category}
                    options={otherColumns}
                    prompt={yPrompt}
                    onChange={(id) => change({ category: id })}
                  />
                  <SelectField
                    label="Comparison value field"
                    value={draft.y[0] ?? null}
                    options={numbers}
                    onChange={(id) => change({ y: [id] })}
                  />
                </>
              ) : (
                <>
                  <fieldset className="field configure-choices">
                    <legend className="field-label">Comparison values</legend>
                    {numbers.length === 0 ? "That dataset has no number fields." : null}
                    {numbers.map(({ id, name }) => {
                      const checked = draft.y.includes(id);
                      return (
                        <label key={id} className="configure-choice">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!checked && draft.y.length >= MAX_Y_COLUMNS}
                            onChange={() =>
                              change({
                                y: checked ? draft.y.filter((y) => y !== id) : [...draft.y, id],
                              })
                            }
                          />
                          {name}
                        </label>
                      );
                    })}
                  </fieldset>
                  <SelectField
                    label="Layout"
                    value={draft.layout}
                    options={Object.entries(LAYOUT_LABELS).map(([id, name]) => ({ id, name }))}
                    onChange={(layout) => change({ layout: layout as Comparison["layout"] })}
                  />
                </>
              )}
            </>
          )}
        </div>
      )}
      {error === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      <div className="comparison-actions">
        <button
          type="button"
          className="button button-primary"
          aria-disabled={ready ? undefined : true}
          onClick={() => {
            if (!ready) return;
            const result = comparisonOf(type, draft, columns, otherColumns, ownY?.id ?? null);
            if (result.ok) submit(result.comparison, NOT_SAVED);
            else setError(result.needs);
          }}
        >
          {saving ? "Saving for everyone…" : "Save for everyone"}
        </button>
        {saved === null ? null : (
          <button
            type="button"
            className="button"
            aria-disabled={editable && !saving ? undefined : true}
            onClick={() => {
              if (editable && !saving) submit(null, NOT_STOPPED);
            }}
          >
            Stop comparing
          </button>
        )}
        <button type="button" className="button" onClick={onClose}>
          Close
        </button>
      </div>
    </section>
  );
}
