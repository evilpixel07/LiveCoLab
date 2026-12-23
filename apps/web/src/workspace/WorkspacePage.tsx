import { lazy, Suspense, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { generatePath, Link, useParams } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { ChatProvider } from "../chat/ChatContext";
import { ChartsOverview } from "../charts/ChartsOverview";
import { EmptyState, FailedState, LoadingSkeleton } from "../components/states";
import { DatasetsPage } from "../datasets/DatasetsPage";
import { InvitesPanel } from "../invites/InvitesPanel";
import { getJson } from "../lib/api";
import { AppShell } from "../shell/AppShell";
import type { InspectorContent } from "../shell/Inspector";
import { MembersPanel } from "./MembersPanel";
import { parseWorkspace } from "./api";
import type { Workspace } from "./api";

// The editor and ECharts load only when a chart is opened, keeping other pages small.
const ChartEditorPage = lazy(() =>
  import("../charts/ChartEditor").then((module) => ({ default: module.ChartEditorPage })),
);

// No chart is open on these pages, so each inspector section shows its empty state.
const inspector: InspectorContent = {
  configure: (
    <EmptyState title="Nothing to configure" headingLevel={3}>
      Open a chart to set its data, axes, and appearance.
    </EmptyState>
  ),
  comments: (
    <EmptyState title="No comments yet" headingLevel={3}>
      Comments on the open chart appear here.
    </EmptyState>
  ),
  history: (
    <EmptyState title="No versions yet" headingLevel={3}>
      Saved versions of the open chart appear here.
    </EmptyState>
  ),
};

type LoadState =
  | { kind: "loading" }
  | { kind: "loaded"; workspace: Workspace }
  | { kind: "not-found" }
  | { kind: "failed" };

/** Shown to non-members and for unknown workspace IDs; the server answers 404 for both. */
function WorkspaceNotFound() {
  return (
    <main className="auth-loading">
      <h1 className="page-title">Workspace not found</h1>
      <EmptyState
        title="This workspace isn’t available"
        action={<Link to="/w">Go to your workspaces</Link>}
      >
        It doesn’t exist, or the account you’re signed in with isn’t a member.
      </EmptyState>
    </main>
  );
}

export function WorkspacePage() {
  const params = useParams();
  const workspaceId = params.workspaceId ?? "";
  return (
    <ChatProvider workspaceId={workspaceId}>
      <WorkspaceSection workspaceId={workspaceId} section={params["*"] ?? ""} />
    </ChatProvider>
  );
}

function WorkspaceSection({ workspaceId, section }: { workspaceId: string; section: string }) {
  const { setUser } = useAuth();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setState({ kind: "loading" });
    getJson(`/api/workspaces/${encodeURIComponent(workspaceId)}`).then(
      ({ status, body }) => {
        if (!active) return;
        if (status === 401) {
          setUser(null);
          return;
        }
        if (status === 404) {
          setState({ kind: "not-found" });
          return;
        }
        const workspace = status === 200 ? parseWorkspace(body) : null;
        setState(workspace === null ? { kind: "failed" } : { kind: "loaded", workspace });
      },
      () => {
        if (active) setState({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [workspaceId, attempt, setUser]);

  if (state.kind === "not-found") {
    return <WorkspaceNotFound />;
  }

  const links = {
    charts: generatePath("/w/:workspaceId", { workspaceId }),
    datasets: generatePath("/w/:workspaceId/datasets", { workspaceId }),
    settings: generatePath("/w/:workspaceId/settings", { workspaceId }),
  };

  // `c/:chartId`: the chart editor, once the workspace is known.
  const chartId = /^c\/([^/]+)$/.exec(section)?.[1];
  if (chartId !== undefined && state.kind === "loaded") {
    return (
      <Suspense
        fallback={
          <AppShell
            workspaceName={state.workspace.name}
            title="Chart"
            links={links}
            inspector={inspector}
          >
            <LoadingSkeleton shape="chart" label="Loading the chart" />
          </AppShell>
        }
      >
        <ChartEditorPage
          key={chartId}
          workspaceId={state.workspace.id}
          workspaceName={state.workspace.name}
          chartId={chartId}
          canRefresh={state.workspace.role !== "viewer"}
          links={links}
        />
      </Suspense>
    );
  }

  let title: string;
  let content: ReactNode;
  if (chartId !== undefined) {
    title = "Chart";
    content = null;
  } else if (section === "") {
    title = "Charts";
    content = state.kind === "loaded" ? <ChartsOverview workspace={state.workspace} /> : null;
  } else if (section === "datasets") {
    title = "Datasets";
    content = state.kind === "loaded" ? <DatasetsPage workspace={state.workspace} /> : null;
  } else if (section === "settings") {
    title = "Settings";
    content =
      state.kind === "loaded" ? (
        <div className="settings-page">
          <MembersPanel
            workspaceId={state.workspace.id}
            canManage={state.workspace.role === "admin"}
            onOwnAccessChanged={() => setAttempt((n) => n + 1)}
          />
          {state.workspace.role === "admin" ? (
            <InvitesPanel workspaceId={state.workspace.id} />
          ) : null}
        </div>
      ) : null;
  } else {
    title = "Page not found";
    content = (
      <EmptyState title="Page not found" action={<Link to={links.charts}>Go to Charts</Link>}>
        This page doesn’t exist in this workspace.
      </EmptyState>
    );
  }

  if (state.kind === "loading") {
    content = <LoadingSkeleton shape="table" label="Loading the workspace" />;
  } else if (state.kind === "failed") {
    content = (
      <FailedState title="Could not load this workspace" onRetry={() => setAttempt((n) => n + 1)}>
        Check your connection and try again.
      </FailedState>
    );
  }

  return (
    <AppShell
      workspaceName={state.kind === "loaded" ? state.workspace.name : ""}
      title={title}
      links={links}
      inspector={inspector}
    >
      {content}
    </AppShell>
  );
}
