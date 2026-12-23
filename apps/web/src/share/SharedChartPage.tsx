import { APP_NAME, type SharedChart } from "@livecolab/shared";
import { useMemo, useState, type ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router";
import { ChartDrawing, ZoomControls, useZoom, type DrawResult } from "../charts/ChartDrawing";
import { readChartTheme } from "../charts/ChartFigure";
import {
  AccessDenied,
  EmptyState,
  FailedState,
  LoadingSkeleton,
  SaveStatus,
  ViewOnlyBadge,
} from "../components/states";
import { withNext } from "../invites/api";
import { renderChart } from "../render/chart";
import { workspacePath } from "../workspace/api";
import { useSharedChart, type SharedView } from "./sharedChart";

// The page a share link opens (COL-05, AC-COL-05-2, PRD D62): the chart to look at and explore,
// with nothing about the people or the workspace behind it.

const FILTERED = "Showing filtered data.";

/** The chart with its exploration controls, as shared pages and embeds show it. */
export function SharedCanvas({ chart }: { chart: SharedChart }) {
  const theme = useMemo(() => readChartTheme(), []);
  const { type, config, columns, rows, filtered } = chart;
  const result = useMemo((): DrawResult => {
    if (filtered && rows.length === 0) return { kind: "noRows" };
    const animation = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    return renderChart(type, config, { columns, rows }, theme, { animation });
  }, [type, config, columns, rows, filtered, theme]);
  const [ranges, setRanges] = useZoom(
    chart,
    result.kind === "chart" ? result.exploration.zoomAxes : null,
  );
  const [wheelZoom, setWheelZoom] = useState(false);
  const [asTable, setAsTable] = useState(false);
  return (
    <div className="chart-editor">
      {result.kind === "chart" ? (
        <div className="chart-toolbar">
          <button
            type="button"
            className="button chart-table-toggle"
            aria-pressed={asTable}
            onClick={() => setAsTable(!asTable)}
          >
            View as table
          </button>
          {asTable ? null : (
            <ZoomControls
              axes={result.exploration.zoomAxes}
              ranges={ranges}
              onRanges={setRanges}
              wheelZoom={wheelZoom}
              onWheelZoom={setWheelZoom}
            />
          )}
        </div>
      ) : null}
      <ChartDrawing
        comments={undefined}
        result={result}
        theme={theme}
        ranges={ranges}
        onRanges={setRanges}
        wheelZoom={wheelZoom}
        names={null}
        clear={null}
        asTable={asTable}
        filterNote={filtered ? FILTERED : ""}
        presence={null}
      />
      {filtered ? <p className="meta">{FILTERED}</p> : null}
    </div>
  );
}

function Message({ children }: { children: ReactNode }) {
  return (
    <main className="shared-page">
      <h1 className="visually-hidden">Shared chart</h1>
      <div className="shared-card">{children}</div>
    </main>
  );
}

/** What to say when there is no chart to show. */
function Unavailable({
  status,
  onRetry,
}: {
  status: Exclude<SharedView["status"], "loading" | "ready">;
  onRetry: () => void;
}) {
  const { pathname } = useLocation();
  switch (status) {
    case "gone":
      return (
        <EmptyState title="This link is no longer available">
          It may have expired or been turned off. Ask the person who shared it for a new one.
        </EmptyState>
      );
    case "unauthenticated":
      return (
        <EmptyState
          title="Sign in to see this chart"
          action={
            <Link className="button button-primary" to={withNext("/signin", pathname)}>
              Sign in
            </Link>
          }
        >
          This link is for members of the chart’s workspace.
        </EmptyState>
      );
    case "forbidden":
      return <AccessDenied actions={<Link to="/w">Go to your workspaces</Link>} />;
    case "rate_limited":
      return (
        <FailedState title="Too many requests" onRetry={onRetry}>
          Shared charts were opened too often from your network. Wait a minute and try again.
        </FailedState>
      );
    case "failed":
      return (
        <FailedState title="Could not load this chart" onRetry={onRetry}>
          Check your connection and try again.
        </FailedState>
      );
  }
}

export function SharedChartPage() {
  const { token = "" } = useParams();
  const { view, reload } = useSharedChart(token);
  if (view.status === "loading") {
    return (
      <Message>
        <LoadingSkeleton shape="chart" label="Loading the chart" />
      </Message>
    );
  }
  if (view.status !== "ready") {
    return (
      <Message>
        <Unavailable status={view.status} onRetry={reload} />
      </Message>
    );
  }
  const { chart, app, live } = view;
  return (
    <main className="shared-page">
      <header className="shared-header">
        <h1 className="page-title">{chart.title}</h1>
        <ViewOnlyBadge />
        {live ? null : <SaveStatus state="reconnecting" />}
        {app === null ? null : (
          <Link className="button" to={`${workspacePath(app.workspaceId)}/c/${app.chartId}`}>
            Open in {APP_NAME}
          </Link>
        )}
      </header>
      <div className="shared-card">
        {chart.failed ? (
          <EmptyState title="This chart can’t be shown right now">
            Its data is being changed. It appears here once it can be drawn again.
          </EmptyState>
        ) : (
          <SharedCanvas chart={chart} />
        )}
      </div>
    </main>
  );
}
