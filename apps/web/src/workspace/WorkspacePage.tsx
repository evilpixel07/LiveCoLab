import type { ReactNode } from "react";
import { generatePath, Link, useParams } from "react-router";
import { EmptyState } from "../components/states";
import { AppShell } from "../shell/AppShell";
import type { InspectorContent } from "../shell/Inspector";

// Until workspaces exist (a later task), the shell shows each section's empty state.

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

export function WorkspacePage() {
  const params = useParams();
  const workspaceId = params.workspaceId ?? "";
  const section = params["*"] ?? "";
  const links = {
    charts: generatePath("/w/:workspaceId", { workspaceId }),
    datasets: generatePath("/w/:workspaceId/datasets", { workspaceId }),
    settings: generatePath("/w/:workspaceId/settings", { workspaceId }),
  };

  let title: string;
  let content: ReactNode;
  if (section === "") {
    title = "Charts";
    content = (
      <EmptyState title="No charts yet">
        Create a chart from a dataset and it appears here.
      </EmptyState>
    );
  } else if (section === "datasets") {
    title = "Datasets";
    content = (
      <EmptyState title="No datasets yet">
        Import a CSV file or connect a public API to add data.
      </EmptyState>
    );
  } else if (section === "settings") {
    title = "Settings";
    content = (
      <EmptyState title="No settings yet">Workspace details and members appear here.</EmptyState>
    );
  } else {
    title = "Page not found";
    content = (
      <EmptyState title="Page not found" action={<Link to={links.charts}>Go to Charts</Link>}>
        This page doesn’t exist in this workspace.
      </EmptyState>
    );
  }

  return (
    <AppShell
      workspaceName={`Workspace ${workspaceId}`}
      title={title}
      links={links}
      inspector={inspector}
    >
      {content}
    </AppShell>
  );
}
