import {
  applyPipeline,
  checkPipeline,
  datasetResponseSchema,
  pipelineSchema,
  type DatasetSourceType,
  type PipelineStep,
  type StepError,
  type TableColumn,
  type TableRow,
} from "@livecolab/shared";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router";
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
import { getJson } from "../lib/api";
import { datasetPath, SOURCE_LABELS } from "./api";
import { loadDatasetRows, savePipeline } from "./pipeline";
import { StepChips } from "./StepChips";
import { AddStepPanel, type StepProblem } from "./StepForms";
import { PREVIEW_ROW_LIMIT, sameSteps, withoutFilters } from "./steps";

interface LoadedDataset {
  name: string;
  sourceType: DatasetSourceType;
  readOnly: boolean;
  columns: TableColumn[];
  rows: TableRow[];
}

type LoadState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "not-found" }
  | { kind: "loaded"; dataset: LoadedDataset };

/**
 * Where the steps on screen stand. `saving` while a save is out; `saved` after it; after a
 * refusal the steps stay on screen, unsaved, with the reason and a way forward (D43).
 */
type SaveState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "changed"; latestVersion: number }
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

  useEffect(() => {
    let active = true;
    setLoad({ kind: "loading" });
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
            setSave({ kind: "changed", latestVersion: answer.latest.pipelineVersion });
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
    const index = steps.indexOf(step);
    const problem = commit(steps.filter((other) => other !== step));
    if (problem !== null) {
      setRemoveError(
        `Step ${index + 1} cannot be removed yet: a later step needs it. ${problem.message}`,
      );
    }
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
          <span className={`source-label source-${dataset.sourceType}`}>
            {SOURCE_LABELS[dataset.sourceType]}
          </span>
          {canEdit ? null : <ViewOnlyBadge />}
          {save.kind === "saving" || save.kind === "saved" ? (
            <SaveStatus state={save.kind} />
          ) : null}
        </div>
      </div>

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
        <SaveProblem
          save={save}
          onRetry={() => void store(steps, version)}
          onSaveOver={(latest) => void store(steps, latest)}
          onUseLatest={reload}
        />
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

/** Why the steps on screen are not saved, and what to do next. */
function SaveProblem({
  save,
  onRetry,
  onSaveOver,
  onUseLatest,
}: {
  save: SaveState;
  onRetry: () => void;
  onSaveOver: (latestVersion: number) => void;
  onUseLatest: () => void;
}) {
  if (save.kind === "changed") {
    return (
      <div className="form-error" role="alert">
        <AlertIcon />
        <p>Someone saved other steps first. Your steps are shown here but not saved.</p>
        <div className="datasets-actions">
          <button type="button" className="button" onClick={onUseLatest}>
            Show their steps
          </button>
          <button
            type="button"
            className="button button-primary"
            onClick={() => onSaveOver(save.latestVersion)}
          >
            Save mine instead
          </button>
        </div>
      </div>
    );
  }
  if (save.kind === "invalid") {
    return (
      <div className="form-error" role="alert">
        <AlertIcon />
        <p>
          {`Not saved. Step ${save.step.stepIndex + 1}: ${save.step.message} The dataset may have changed since it was opened.`}
        </p>
        <button type="button" className="button" onClick={onUseLatest}>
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
