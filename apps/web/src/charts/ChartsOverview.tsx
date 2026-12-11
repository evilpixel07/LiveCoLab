import { useEffect, useState } from "react";
import { useAuth } from "../auth/AuthContext";
import { AlertIcon } from "../components/icons";
import { EmptyState, FailedState, LoadingSkeleton } from "../components/states";
import { getJson, postJson } from "../lib/api";
import type { Workspace } from "../workspace/api";
import { Link } from "react-router";
import { CHART_TYPE_LABELS, chartPath, chartsPath, parseCharts, parseCreatedChart } from "./api";
import type { ChartSummary } from "./api";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type ListState =
  { kind: "loading" } | { kind: "loaded"; charts: ChartSummary[] } | { kind: "failed" };

/**
 * The workspace overview: the charts the caller can view, with title, type, dataset, and last
 * updated time. Editors and admins create a bar chart of the Sample data. Each title opens the
 * chart editor.
 */
export function ChartsOverview({ workspace }: { workspace: Workspace }) {
  const { setUser } = useAuth();
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const canCreate = workspace.role !== "viewer";
  const url = chartsPath(workspace.id);

  useEffect(() => {
    let active = true;
    getJson(url).then(
      ({ status: code, body }) => {
        if (!active) return;
        if (code === 401) {
          setUser(null);
          return;
        }
        const charts = code === 200 ? parseCharts(body) : null;
        setList(charts === null ? { kind: "failed" } : { kind: "loaded", charts });
      },
      () => {
        if (active) setList({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [url, attempt, setUser]);

  function reload() {
    setAttempt((n) => n + 1);
  }

  async function create() {
    if (creating) return;
    setCreating(true);
    setError(null);
    setStatus(null);
    try {
      const { status: code, body } = await postJson(url, { type: "bar" });
      const chart = code === 201 ? parseCreatedChart(body) : null;
      if (chart !== null) {
        setStatus(`Created “${chart.title}”.`);
        reload();
      } else if (code === 401) {
        setUser(null);
      } else {
        setError(GENERIC_ERROR);
      }
    } catch {
      setError(NETWORK_ERROR);
    } finally {
      setCreating(false);
    }
  }

  const createButton = canCreate ? (
    <button
      type="button"
      className="button button-primary"
      aria-disabled={creating || undefined}
      onClick={() => void create()}
    >
      {creating ? "Creating chart…" : "Create chart"}
    </button>
  ) : undefined;

  const feedback = (
    <>
      {error === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      <p className="meta" role="status">
        {status}
      </p>
    </>
  );

  if (list.kind === "loading") {
    return <LoadingSkeleton shape="table" label="Loading charts" />;
  }
  if (list.kind === "failed") {
    return (
      <FailedState title="Could not load charts" onRetry={reload}>
        Check your connection and try again.
      </FailedState>
    );
  }
  // The status and error stay mounted when the first chart replaces the empty state, so the
  // "Created" message is announced.
  if (list.charts.length === 0) {
    return (
      <div className="charts-overview">
        {feedback}
        <EmptyState title="No charts yet" action={createButton}>
          {canCreate
            ? "Create a bar chart of the Sample data and it appears here."
            : "Charts that editors create appear here."}
        </EmptyState>
      </div>
    );
  }
  return (
    <div className="charts-overview">
      {feedback}
      {createButton === undefined ? null : <div className="charts-actions">{createButton}</div>}
      <div className="charts-table-wrap">
        <table className="charts-table">
          <caption className="visually-hidden">Charts</caption>
          <thead>
            <tr>
              <th scope="col">Title</th>
              <th scope="col">Type</th>
              <th scope="col">Dataset</th>
              <th scope="col">Updated</th>
            </tr>
          </thead>
          <tbody>
            {list.charts.map((chart) => (
              <tr key={chart.id}>
                <td>
                  <Link to={chartPath(workspace.id, chart.id)}>{chart.title}</Link>
                </td>
                <td>{CHART_TYPE_LABELS[chart.type]}</td>
                <td>{chart.dataset.name}</td>
                <td className="tabular-nums">
                  <time dateTime={chart.updatedAt}>
                    {dateFormat.format(new Date(chart.updatedAt))}
                  </time>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
