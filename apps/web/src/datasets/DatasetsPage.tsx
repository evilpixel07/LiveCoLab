import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { chartPath, chartsPath, parseCreatedChart } from "../charts/api";
import { AlertIcon } from "../components/icons";
import { EmptyState, FailedState, LoadingSkeleton } from "../components/states";
import { getJson, postJson } from "../lib/api";
import type { Workspace } from "../workspace/api";
import { datasetsPath, parseDatasets, SOURCE_LABELS, type DatasetSummary } from "./api";
import { DatasetView } from "./DatasetView";
import { ImportWizard, type ReplaceTarget } from "./ImportWizard";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type ListState =
  { kind: "loading" } | { kind: "loaded"; datasets: DatasetSummary[] } | { kind: "failed" };

type View = { kind: "list" } | { kind: "import"; replace?: ReplaceTarget };

/**
 * The Datasets screen (DESIGN.md: Datasets): every dataset of the workspace with its source,
 * row count, and update time. Editors and admins import a file or connect a public API as a new
 * dataset, replace a dataset's data, and create a chart from a dataset. `?dataset=<id>` opens a
 * dataset's rows with its transformation steps (`DatasetView`); the rail keeps Datasets selected
 * there.
 */
export function DatasetsPage({ workspace }: { workspace: Workspace }) {
  const { setUser } = useAuth();
  const navigate = useNavigate();
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View>({ kind: "list" });
  const [creating, setCreating] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searchParams] = useSearchParams();
  const openDataset = searchParams.get("dataset");
  const canEdit = workspace.role !== "viewer";
  const url = datasetsPath(workspace.id);

  // Also read again when a dataset closes: it may have been refreshed or duplicated there.
  const listShown = openDataset === null;
  useEffect(() => {
    if (!listShown) return;
    let active = true;
    getJson(url).then(
      ({ status, body }) => {
        if (!active) return;
        if (status === 401) {
          setUser(null);
          return;
        }
        const datasets = status === 200 ? parseDatasets(body) : null;
        setList(datasets === null ? { kind: "failed" } : { kind: "loaded", datasets });
      },
      () => {
        if (active) setList({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [url, attempt, setUser, listShown]);

  const reload = () => setAttempt((n) => n + 1);
  const listPath = `/w/${encodeURIComponent(workspace.id)}/datasets`;

  async function createChart(datasetId: string) {
    if (creating !== null) return;
    setCreating(datasetId);
    setError(null);
    try {
      const { status, body } = await postJson(chartsPath(workspace.id), {
        type: "bar",
        datasetId,
      });
      const chart = status === 201 ? parseCreatedChart(body) : null;
      if (chart !== null) {
        void navigate(chartPath(workspace.id, chart.id));
        return;
      }
      if (status === 401) setUser(null);
      else setError("Could not create the chart. Try again.");
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    }
    setCreating(null);
  }

  if (openDataset !== null && view.kind === "list") {
    return (
      <div className="datasets-page">
        <DatasetView
          key={openDataset}
          datasetId={openDataset}
          canEdit={canEdit}
          backTo={listPath}
        />
      </div>
    );
  }

  if (view.kind === "import") {
    return (
      <div className="datasets-page">
        <ImportWizard
          workspaceId={workspace.id}
          {...(view.replace === undefined ? {} : { replace: view.replace })}
          onClose={() => setView({ kind: "list" })}
          onImported={reload}
          onCreateChart={(datasetId) => void createChart(datasetId)}
        />
        {error === null ? null : (
          <div className="form-error" role="alert">
            <AlertIcon />
            <p>{error}</p>
          </div>
        )}
      </div>
    );
  }

  const importButton = canEdit ? (
    <button
      type="button"
      className="button button-primary"
      onClick={() => setView({ kind: "import" })}
    >
      Import data
    </button>
  ) : undefined;

  if (list.kind === "loading") return <LoadingSkeleton shape="table" label="Loading datasets" />;
  if (list.kind === "failed") {
    return (
      <FailedState title="Could not load datasets" onRetry={reload}>
        Check your connection and try again.
      </FailedState>
    );
  }
  if (list.datasets.length === 0) {
    return (
      <EmptyState title="No datasets yet" action={importButton}>
        {canEdit
          ? "Import a CSV, JSON, or Excel file, or connect a public API, to add data."
          : "Datasets that editors import appear here."}
      </EmptyState>
    );
  }
  return (
    <div className="datasets-page">
      {importButton === undefined ? null : <div className="charts-actions">{importButton}</div>}
      {error === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      <div className="charts-table-wrap">
        <table className="charts-table">
          <caption className="visually-hidden">Datasets</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Source</th>
              <th scope="col">Rows</th>
              <th scope="col">Charts</th>
              <th scope="col">Updated</th>
              {canEdit ? (
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {list.datasets.map((dataset) => (
              <tr key={dataset.id}>
                <th scope="row" className="datasets-name">
                  <Link to={`?${new URLSearchParams({ dataset: dataset.id }).toString()}`}>
                    {dataset.name}
                  </Link>
                </th>
                <td>
                  <span className={`source-label source-${dataset.sourceType}`}>
                    {SOURCE_LABELS[dataset.sourceType]}
                  </span>
                </td>
                <td className="tabular-nums">{dataset.rowCount.toLocaleString()}</td>
                <td className="tabular-nums">{dataset.chartCount.toLocaleString()}</td>
                <td className="tabular-nums">
                  <time dateTime={dataset.updatedAt}>
                    {dateFormat.format(new Date(dataset.updatedAt))}
                  </time>
                </td>
                {canEdit ? (
                  <td>
                    <div className="datasets-actions">
                      <button
                        type="button"
                        className="button"
                        aria-label={`Create chart from ${dataset.name}`}
                        aria-disabled={creating !== null || undefined}
                        onClick={() => void createChart(dataset.id)}
                      >
                        {creating === dataset.id ? "Creating…" : "Create chart"}
                      </button>
                      {dataset.readOnly ? null : (
                        <button
                          type="button"
                          className="button"
                          aria-label={`Replace data of ${dataset.name}`}
                          onClick={() =>
                            setView({
                              kind: "import",
                              replace: {
                                id: dataset.id,
                                name: dataset.name,
                                revision: dataset.revision,
                                chartCount: dataset.chartCount,
                              },
                            })
                          }
                        >
                          Replace data
                        </button>
                      )}
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
