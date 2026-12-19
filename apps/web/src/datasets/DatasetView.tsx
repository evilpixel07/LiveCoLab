import {
  applyPipeline,
  checkPipeline,
  datasetResponseSchema,
  pipelineSchema,
  type ApiSourceStatus,
  type DatasetSourceType,
  type PipelineStep,
  type StepError,
  type TableColumn,
  type TableRow,
} from "@livecolab/shared";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AlertIcon } from "../components/icons";
import {
  EmptyState,
  FailedState,
  LoadingSkeleton,
  NoMatchingRows,
  SaveStatus,
  ViewOnlyBadge,
} from "../components/states";
import { getJson, postJson } from "../lib/api";
import { datasetPath, parseDuplicated, SOURCE_LABELS } from "./api";
import { loadDatasetRows, savePipeline } from "./pipeline";
import { SourceStatus } from "./SourceStatus";
import { StepChips } from "./StepChips";
import { AddStepPanel, type StepProblem } from "./StepForms";
import { explainRemoval, PREVIEW_ROW_LIMIT, sameSteps, withoutFilters } from "./steps";

interface LoadedDataset {
  name: string;
  sourceType: DatasetSourceType;
  readOnly: boolean;
  source: ApiSourceStatus | null;
  columns: TableColumn[];
  rows: TableRow[];
}

type LoadState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "not-found" }
  | { kind: "loaded"; dataset: LoadedDataset };

/** The steps saved for everyone when a save was refused as stale, and their version. */
interface LatestSteps {
  pipeline: PipelineStep[];
  pipelineVersion: number;
}

/**
 * Where the steps on screen stand. `saving` while a save is out; `saved` after it; after a
 * refusal the steps stay on screen, unsaved, with the reason and a way forward (D43). After a
 * stale save (`changed`) the latest saved steps are shown for review before anything is chosen.
 */
type SaveState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "changed"; latest: LatestSteps }
  | { kind: "invalid"; step: StepError }
  | { kind: "failed" };

/**
 * A dataset's rows after its transformation steps, with the steps as chips (DESIGN.md: Datasets,
 * PRD DATA-08 to DATA-10). Editors add steps, remove a chip, reset, and clear filters; each
 * change is saved at once for everyone (D44), and the charts on the dataset redraw live. The
 * preview runs the same shared steps on the dataset's rows in the browser.
 */
export function DatasetView({
  datasetId,
  canEdit,
  backTo,
}: {
  datasetId: string;
  canEdit: boolean;
  backTo: string;
}) {
  const { setUser } = useAuth();
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [steps, setSteps] = useState<PipelineStep[]>([]);
  const [version, setVersion] = useState(0);
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const headingId = useId();
  const navigate = useNavigate();
  const [copying, setCopying] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  // Set before reloading after a refresh, so the rows on screen stay until the new ones are here.
  const keepShown = useRef(false);

  useEffect(() => {
    let active = true;
    if (!keepShown.current) setLoad({ kind: "loading" });
    keepShown.current = false;
    void (async () => {
      try {
        const { status, body } = await getJson(datasetPath(datasetId));
        if (!active) return;
        if (status === 401) {
          setUser(null);
          return;
        }
        if (status === 404 || status === 403) {
          setLoad({ kind: "not-found" });
          return;
        }
        const meta =
          status === 200 ? datasetResponseSchema.safeParse(body).data?.dataset : undefined;
        if (meta === undefined) {
          setLoad({ kind: "failed" });
          return;
        }
        const rows = await loadDatasetRows(datasetId, meta.revision);
        if (!active) return;
        if (!rows.ok) {
          // The data changed while it was read: start again from the dataset itself.
          if (rows.reason === "changed") setAttempt((n) => n + 1);
          else setLoad({ kind: "failed" });
          return;
        }
        setSteps(meta.pipeline);
        setVersion(meta.pipelineVersion);
        setSave({ kind: "idle" });
        setRemoveError(null);
        setLoad({
          kind: "loaded",
          dataset: {
            name: meta.name,
            sourceType: meta.sourceType,
            readOnly: meta.readOnly,
            source: meta.source,
            columns: meta.columns,
            rows: rows.rows,
          },
        });
      } catch {
        if (active) setLoad({ kind: "failed" });
      }
    })();
    return () => {
      active = false;
    };
  }, [datasetId, attempt, setUser]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  /** "Duplicate as editable" (A6): opens a copy whose cells can be edited and is never refreshed. */
  async function duplicate() {
    if (copying) return;
    setCopying(true);
    setCopyError(null);
    try {
      const { status, body } = await postJson(`${datasetPath(datasetId)}/duplicate`);
      const copyId = status === 201 ? parseDuplicated(body) : null;
      if (copyId !== null) {
        void navigate(`${backTo}?${new URLSearchParams({ dataset: copyId }).toString()}`);
        return;
      }
      if (status === 401) setUser(null);
      else setCopyError("Could not duplicate the dataset. Try again.");
    } catch {
      setCopyError("Could not reach the server. Check your connection and try again.");
    }
    setCopying(false);
  }

  const dataset = load.kind === "loaded" ? load.dataset : null;
  const result = useMemo(
    () => (dataset === null ? null : applyPipeline(dataset, steps)),
    [dataset, steps],
  );
  const saving = save.kind === "saving";

  /** Saves `next` over the steps at `base`; the steps stay on screen whatever the answer. */
  const store = useCallback(
    async (next: PipelineStep[], base: number) => {
      setSteps(next);
      setSave({ kind: "saving" });
      setRemoveError(null);
      const answer = await savePipeline(datasetId, next, base);
      switch (answer.kind) {
        case "saved":
          setSteps(answer.pipeline);
          setVersion(answer.pipelineVersion);
          setSave({ kind: "saved" });
          return;
        case "changed":
          if (sameSteps(answer.latest.pipeline, next)) {
            // The earlier save went through; only its answer was lost.
            setSteps(answer.latest.pipeline);
            setVersion(answer.latest.pipelineVersion);
            setSave({ kind: "saved" });
          } else {
            setSave({ kind: "changed", latest: answer.latest });
          }
          return;
        case "invalid":
          setSave({ kind: "invalid", step: answer.step });
          return;
        case "failed":
          if (answer.status === 401) setUser(null);
          setSave({ kind: "failed" });
      }
    },
    [datasetId, setUser],
  );

  if (load.kind === "loading") return <LoadingSkeleton shape="table" label="Loading the dataset" />;
  if (load.kind === "not-found") {
    return (
      <EmptyState
        title="This dataset isn’t available"
        action={
          <Link className="button" to={backTo}>
            Back to datasets
          </Link>
        }
      >
        It may have been deleted, or it belongs to another workspace.
      </EmptyState>
    );
  }
  if (load.kind === "failed" || dataset === null || result === null) {
    return (
      <FailedState title="Could not load the dataset" onRetry={reload}>
        Check your connection and try again.
      </FailedState>
    );
  }

  /** Checks `next` as the server will, then saves it; or says why it cannot be saved. */
  function commit(next: PipelineStep[]): StepProblem | null {
    if (dataset === null || saving) return { message: "Wait for the last change to save." };
    const shape = pipelineSchema.safeParse(next);
    if (!shape.success) return { message: shape.error.issues[0]?.message ?? "Check the step." };
    const check = checkPipeline(dataset.columns, shape.data);
    if (!check.ok) {
      const { message, position } = check.error;
      return position === undefined ? { message } : { message, position };
    }
    void store(shape.data, version);
    return null;
  }

  function remove(step: PipelineStep) {
    if (dataset === null || saving) return;
    const blocked = explainRemoval(dataset.columns, steps, steps.indexOf(step));
    if (blocked !== null) {
      setRemoveError(blocked);
      return;
    }
    commit(steps.filter((other) => other !== step));
  }

  const failedStep = !result.ok ? result.error : save.kind === "invalid" ? save.step : null;
  const outputColumns = result.ok ? result.table.columns : dataset.columns;
  const blockedReason =
    failedStep === null
      ? null
      : `Step ${failedStep.stepIndex + 1} cannot run. Remove it or reset the steps to add more.`;
  const hasFilters = steps.some((step) => step.type === "filter");

  return (
    <section className="dataset-view" aria-labelledby={headingId}>
      <div className="dataset-view-head">
        <div className="dataset-view-title">
          <Link className="button" to={backTo}>
            Back to datasets
          </Link>
          <h2 id={headingId} className="panel-title">
            {dataset.name}
          </h2>
          {dataset.source === null ? (
            <span className={`source-label source-${dataset.sourceType}`}>
              {SOURCE_LABELS[dataset.sourceType]}
            </span>
          ) : null}
          {canEdit ? null : <ViewOnlyBadge />}
          {save.kind === "saving" || save.kind === "saved" ? (
            <SaveStatus state={save.kind} />
          ) : null}
        </div>
      </div>

      {dataset.source === null ? null : (
        <SourceStatus
          datasetId={datasetId}
          source={dataset.source}
          canRefresh={canEdit}
          blockedReason={
            save.kind === "idle" || save.kind === "saved"
              ? null
              : "Your steps are not saved. Save or drop them before refreshing."
          }
          explainDates
          onRefreshed={() => {
            keepShown.current = true;
            reload();
          }}
          onFailed={(source) => setLoad({ kind: "loaded", dataset: { ...dataset, source } })}
          actions={
            canEdit ? (
              <button
                type="button"
                className="button"
                aria-disabled={copying || undefined}
                onClick={() => void duplicate()}
              >
                {copying ? "Duplicating…" : "Duplicate as editable"}
              </button>
            ) : null
          }
        />
      )}
      {copyError === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{copyError}</p>
        </div>
      )}

      <div className="dataset-steps">
        <div className="dataset-steps-head">
          <h3 className="panel-title">Steps</h3>
          {canEdit && steps.length > 0 ? (
            <button
              type="button"
              className="button"
              aria-disabled={saving || undefined}
              onClick={() => {
                if (!saving) setConfirmReset(true);
              }}
            >
              Reset steps
            </button>
          ) : null}
        </div>
        {steps.length === 0 ? (
          <p className="meta">
            {canEdit
              ? "No steps yet. Charts on this dataset draw its rows as they are."
              : "No steps. Charts on this dataset draw its rows as they are."}
          </p>
        ) : (
          <StepChips
            columns={dataset.columns}
            steps={steps}
            failedStep={failedStep}
            notes={result.ok ? result.notes : []}
            disabled={saving}
            {...(canEdit ? { onRemove: remove } : {})}
          />
        )}
        {removeError === null ? null : (
          <div className="form-error" role="alert">
            <AlertIcon />
            <p>{removeError}</p>
          </div>
        )}
        {save.kind === "changed" ? (
          <StepConflict
            columns={dataset.columns}
            mine={steps}
            latest={save.latest}
            onKeepLatest={() => {
              setSteps(save.latest.pipeline);
              setVersion(save.latest.pipelineVersion);
              setSave({ kind: "idle" });
            }}
            onReplace={() => void store(steps, save.latest.pipelineVersion)}
          />
        ) : (
          <SaveProblem save={save} onRetry={() => void store(steps, version)} onReload={reload} />
        )}
        {canEdit ? (
          <AddStepPanel
            columns={outputColumns}
            disabled={saving}
            blockedReason={blockedReason}
            onAdd={(step) => commit([...steps, step])}
          />
        ) : null}
      </div>

      <Preview
        result={result}
        hasFilters={hasFilters}
        onClearFilters={() => {
          setRemoveError(null);
          commit(withoutFilters(steps));
        }}
        canEdit={canEdit}
      />

      <ConfirmDialog
        open={confirmReset}
        title="Reset the steps?"
        confirmLabel="Reset steps"
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => {
          setConfirmReset(false);
          commit([]);
        }}
      >
        Every step is removed for everyone, and charts on this dataset draw its rows as they are.
      </ConfirmDialog>
    </section>
  );
}

const stepCount = (count: number) => (count === 1 ? "1 step" : `${count} steps`);
const savedSteps = (count: number) =>
  count === 0 ? "no saved steps" : count === 1 ? "this saved step" : `these ${count} saved steps`;

/**
 * A stale save (409 `pipeline_changed`): the editor's steps stay on screen, unsaved, and the
 * steps saved for everyone now are shown for review before choosing. Replacing saves the
 * editor's steps against the version shown here, so a save made after this review is another
 * conflict rather than being overwritten unseen.
 */
function StepConflict({
  columns,
  mine,
  latest,
  onKeepLatest,
  onReplace,
}: {
  columns: readonly TableColumn[];
  mine: readonly PipelineStep[];
  latest: LatestSteps;
  onKeepLatest: () => void;
  onReplace: () => void;
}) {
  const headingId = useId();
  return (
    <section className="step-conflict" aria-labelledby={headingId}>
      <div className="step-conflict-head">
        <AlertIcon />
        <h4 id={headingId} className="field-label">
          Someone saved other steps first
        </h4>
      </div>
      <p role="alert">
        {`Your ${stepCount(mine.length)} above ${mine.length === 1 ? "is" : "are"} not saved. These are the steps saved for everyone now:`}
      </p>
      {latest.pipeline.length === 0 ? (
        <p className="meta">No steps are saved now: charts draw the rows as they are.</p>
      ) : (
        <StepChips columns={columns} steps={latest.pipeline} label="Latest saved steps" />
      )}
      <p className="meta">
        {`Replacing saves your ${stepCount(mine.length)} for everyone in place of ${savedSteps(latest.pipeline.length)}. Keeping them drops your unsaved steps.`}
      </p>
      <div className="datasets-actions">
        <button type="button" className="button" onClick={onKeepLatest}>
          Keep the saved steps
        </button>
        <button type="button" className="button button-primary" onClick={onReplace}>
          Replace the shared steps with mine
        </button>
      </div>
    </section>
  );
}

/** Why the steps on screen are not saved, and what to do next. */
function SaveProblem({
  save,
  onRetry,
  onReload,
}: {
  save: SaveState;
  onRetry: () => void;
  onReload: () => void;
}) {
  if (save.kind === "invalid") {
    return (
      <div className="form-error" role="alert">
        <AlertIcon />
        <p>
          {`Not saved. Step ${save.step.stepIndex + 1}: ${save.step.message} The dataset may have changed since it was opened.`}
        </p>
        <button type="button" className="button" onClick={onReload}>
          Reload the dataset
        </button>
      </div>
    );
  }
  if (save.kind === "failed") {
    return (
      <div className="form-error" role="alert">
        <AlertIcon />
        <p>Could not save the steps. They are kept here until you try again.</p>
        <button type="button" className="button" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  return null;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

/** The rows after the steps: the first `PREVIEW_ROW_LIMIT`, the count, or why there are none. */
function Preview({
  result,
  hasFilters,
  onClearFilters,
  canEdit,
}: {
  result: ReturnType<typeof applyPipeline>;
  hasFilters: boolean;
  onClearFilters: () => void;
  canEdit: boolean;
}) {
  const captionId = useId();
  if (!result.ok) {
    return (
      <EmptyState title="The data steps cannot run" headingLevel={3}>
        {`Step ${result.error.stepIndex + 1}: ${result.error.message}`}
      </EmptyState>
    );
  }
  const { columns, rows } = result.table;
  if (rows.length === 0) {
    if (hasFilters && canEdit) return <NoMatchingRows onClearFilters={onClearFilters} />;
    return (
      <EmptyState title="No rows" headingLevel={3}>
        {hasFilters ? "No rows match the current filters." : "This dataset has no rows."}
      </EmptyState>
    );
  }
  const shown = rows.slice(0, PREVIEW_ROW_LIMIT);
  return (
    <div className="dataset-preview">
      <p className="meta tabular-nums" id={captionId}>
        {rows.length > shown.length
          ? `Showing the first ${shown.length.toLocaleString()} of ${rows.length.toLocaleString()} rows`
          : rows.length === 1
            ? "1 row"
            : `${rows.length.toLocaleString()} rows`}
      </p>
      <div className="charts-table-wrap" tabIndex={0} role="region" aria-labelledby={captionId}>
        <table className="charts-table dataset-preview-table">
          <caption className="visually-hidden">Rows after the steps</caption>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.id} scope="col">
                  {column.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, index) => (
              <tr key={`${row.id}-${index}`}>
                {columns.map((column) => (
                  <td
                    key={column.id}
                    className={
                      column.type === "number" ? "tabular-nums dataset-cell-number" : undefined
                    }
                  >
                    {cellText(row.data[column.id])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
