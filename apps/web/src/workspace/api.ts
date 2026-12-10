import {
  workspaceListResponseSchema,
  workspaceResponseSchema,
  type WorkspaceSummary,
} from "@livecolab/shared";

export type Workspace = WorkspaceSummary;

/** Reads `{workspace}` from a create, rename, or `GET /api/workspaces/:id` response. */
export function parseWorkspace(body: unknown): Workspace | null {
  return workspaceResponseSchema.safeParse(body).data?.workspace ?? null;
}

/** Reads `{workspaces}` from `GET /api/workspaces`. */
export function parseWorkspaces(body: unknown): Workspace[] | null {
  return workspaceListResponseSchema.safeParse(body).data?.workspaces ?? null;
}

export function workspacePath(id: string): string {
  return `/w/${encodeURIComponent(id)}`;
}
