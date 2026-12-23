import { APP_NAME } from "@livecolab/shared";
import type { ReactNode } from "react";
import { useParams } from "react-router";
import { EmptyState, FailedState, LoadingSkeleton, SaveStatus } from "../components/states";
import { SharedCanvas } from "./SharedChartPage";
import { useSharedChart } from "./sharedChart";

// The chart inside another site's page (COL-06, PRD D63): only the title, the chart, and its
// controls, filling the frame. No links lead out of it.

function EmbedContent({ view, reload }: ReturnType<typeof useSharedChart>): ReactNode {
  switch (view.status) {
    case "loading":
      return <LoadingSkeleton shape="chart" label="Loading the chart" />;
    case "ready":
      return (
        <>
          <header className="shared-header">
            <h1 className="embed-title">{view.chart.title}</h1>
            {view.live ? null : <SaveStatus state="reconnecting" />}
          </header>
          {view.chart.failed ? (
            <EmptyState title="This chart can’t be shown right now">
              Its data is being changed. It appears here once it can be drawn again.
            </EmptyState>
          ) : (
            <SharedCanvas chart={view.chart} />
          )}
          <p className="meta embed-credit">Made with {APP_NAME}</p>
        </>
      );
    case "rate_limited":
      return (
        <FailedState title="Too many requests" onRetry={reload}>
          Charts were opened too often from your network. Wait a minute and try again.
        </FailedState>
      );
    case "failed":
      return (
        <FailedState title="Could not load this chart" onRetry={reload}>
          Check your connection and try again.
        </FailedState>
      );
    // An embed never asks its visitors to sign in, so every refusal reads the same.
    case "gone":
    case "unauthenticated":
    case "forbidden":
      return (
        <EmptyState title="This chart is no longer available">
          Sharing may have expired or been turned off.
        </EmptyState>
      );
  }
}

export function EmbedPage() {
  const { token = "" } = useParams();
  const shared = useSharedChart(token);
  return (
    <main className="embed-page">
      {shared.view.status === "ready" ? null : <h1 className="visually-hidden">Embedded chart</h1>}
      <EmbedContent {...shared} />
    </main>
  );
}
