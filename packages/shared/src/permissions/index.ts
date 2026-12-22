import type { WorkspaceRole } from "../workspaces.js";

// The one authorization resolver (ARCHITECTURE.md section 6). HTTP guards and socket handlers
// both call `can()`. Every input comes from stored records: the caller's membership, the chart's
// restricted flag, and the caller's chart override. Anything not granted below is denied.

/** Every action `can()` decides, from the permission matrix (ARCHITECTURE.md section 6.2). */
export const PERMISSION_ACTIONS = [
  "workspace.read",
  "workspace.manage",
  "member.manage",
  "chart.create",
  "chart.view",
  "chart.edit",
  "version.saveNamed",
  "version.restore",
  "chart.manageAccess",
  "chart.delete",
  "share.manage",
  "annotation.create",
  "comment.create",
  "comment.editOwn",
  "comment.deleteOwn",
  "annotation.resolve",
  "dataset.read",
  "dataset.import",
  "dataset.pipeline",
  "dataset.duplicate",
  "apiSource.create",
  "apiSource.refresh",
  "dataset.replace",
  "dataset.delete",
  "chat.read",
  "chat.send",
  "presence.read",
  "presence.cursor",
] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

/** A per-chart override an admin gives one member (`ChartAccess.level`). */
export type ChartOverrideLevel = "view" | "edit";

/** A member's effective access to one chart, lowest to highest. */
export type ChartLevel = "none" | "view" | "edit" | "manage";

/** The caller's stored membership in one workspace. */
export interface Membership {
  workspaceId: string;
  role: WorkspaceRole;
}

/** A signed-in user. `membership` is their membership in the resource's workspace, if any. */
export interface UserPrincipal {
  kind: "user";
  userId: string;
  membership: Membership | null;
}

/**
 * A request made through a share link or embed. Public links and embeds are anonymous. A
 * members link also carries the signed-in user, and never grants more than they already have.
 */
export interface TokenPrincipal {
  kind: "token";
  tokenType: "public" | "embed" | "members";
  /** The one chart the link or embed was created for. */
  chartId: string;
  user: { userId: string; membership: Membership | null } | null;
}

export type Principal = UserPrincipal | TokenPrincipal;

export interface WorkspaceResource {
  kind: "workspace";
  workspaceId: string;
}

export interface DatasetResource {
  kind: "dataset";
  workspaceId: string;
  datasetId: string;
}

export interface ChartResource {
  kind: "chart";
  workspaceId: string;
  chartId: string;
  restricted: boolean;
  /** The caller's override on this chart, or null when they have none. */
  override: ChartOverrideLevel | null;
}

/** An annotation or a comment, with the chart it belongs to and its author. */
export interface AuthoredResource {
  kind: "annotation" | "comment";
  chart: ChartResource;
  authorId: string;
}

export type Resource = WorkspaceResource | DatasetResource | ChartResource | AuthoredResource;

/** The workspace a resource belongs to. */
export function resourceWorkspaceId(resource: Resource): string {
  return "chart" in resource ? resource.chart.workspaceId : resource.workspaceId;
}

const ROLE_RANK: Record<WorkspaceRole, number> = { viewer: 0, editor: 1, admin: 2 };
const LEVEL_RANK: Record<ChartLevel, number> = { none: 0, view: 1, edit: 2, manage: 3 };

/**
 * Actions decided by the workspace role alone, with the lowest role that may take them. Chart
 * restriction and overrides never change these: `dataset.read` depends only on membership (D9),
 * and an override never grants `dataset.replace` or the other dataset writes (D1).
 */
const WORKSPACE_ACTIONS: Partial<Record<PermissionAction, WorkspaceRole>> = {
  "workspace.read": "viewer",
  "workspace.manage": "admin",
  "member.manage": "admin",
  "chart.create": "editor",
  "dataset.read": "viewer",
  "dataset.import": "editor",
  "dataset.pipeline": "editor",
  "dataset.duplicate": "editor",
  "apiSource.create": "editor",
  "apiSource.refresh": "editor",
  "dataset.replace": "editor",
  "dataset.delete": "admin",
  "chat.read": "viewer",
  "chat.send": "viewer",
};

/** Actions on one chart, with the lowest effective chart level that may take them. */
const CHART_ACTIONS: Partial<Record<PermissionAction, ChartLevel>> = {
  "chart.view": "view",
  "chart.edit": "edit",
  "version.saveNamed": "edit",
  "version.restore": "edit",
  "chart.manageAccess": "manage",
  "chart.delete": "manage",
  "share.manage": "manage",
  "annotation.create": "view",
  "comment.create": "view",
  "presence.read": "view",
  "presence.cursor": "view",
};

/**
 * Actions on an annotation or comment. The author may take them while they can still see the
 * chart; otherwise the caller needs the level given here.
 */
const AUTHORED_ACTIONS: Partial<
  Record<PermissionAction, { kind: AuthoredResource["kind"]; level: ChartLevel }>
> = {
  "comment.editOwn": { kind: "comment", level: "manage" },
  "comment.deleteOwn": { kind: "comment", level: "manage" },
  "annotation.resolve": { kind: "annotation", level: "edit" },
};

/** What a members link allows, at most: reading, and commenting on its chart. */
const MEMBERS_LINK_ACTIONS: ReadonlySet<PermissionAction> = new Set<PermissionAction>([
  "workspace.read",
  "chart.view",
  "annotation.create",
  "comment.create",
  "comment.editOwn",
  "comment.deleteOwn",
]);

/**
 * A member's effective level on a chart (ARCHITECTURE.md section 6.1): admins always manage; an
 * override replaces the role, up or down; a restricted chart is hidden from everyone else;
 * otherwise editors edit and viewers view. Non-members, and members of another workspace, get
 * `none`.
 */
export function effectiveChartLevel(
  membership: Membership | null,
  chart: { workspaceId: string; restricted: boolean },
  override: ChartOverrideLevel | null,
): ChartLevel {
  if (membership === null || membership.workspaceId !== chart.workspaceId) return "none";
  if (membership.role === "admin") return "manage";
  if (override !== null) return override;
  if (chart.restricted) return "none";
  return membership.role === "editor" ? "edit" : "view";
}

function chartOf(resource: Resource): ChartResource | null {
  if (resource.kind === "chart") return resource;
  if (resource.kind === "annotation" || resource.kind === "comment") return resource.chart;
  return null;
}

function atLeast(level: ChartLevel, needed: ChartLevel): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[needed];
}

/**
 * Whether a chart level allows a chart action, by the rule `can()` applies to members. For events
 * too frequent to load records for each one, such as cursors: the level is the one `can()` found
 * from stored records when the socket joined, which live revocation keeps current.
 */
export function chartLevelAllows(level: ChartLevel, action: PermissionAction): boolean {
  const needed = CHART_ACTIONS[action];
  return needed !== undefined && atLeast(level, needed);
}

/** The member rules: the role for workspace actions, the effective chart level for the rest. */
function memberCan(
  userId: string,
  membership: Membership | null,
  action: PermissionAction,
  resource: Resource,
): boolean {
  if (membership === null || membership.workspaceId !== resourceWorkspaceId(resource)) {
    return false;
  }
  const role = WORKSPACE_ACTIONS[action];
  if (role !== undefined) return ROLE_RANK[membership.role] >= ROLE_RANK[role];

  const chart = chartOf(resource);
  if (chart === null) return false;
  const level = effectiveChartLevel(membership, chart, chart.override);

  const chartLevel = CHART_ACTIONS[action];
  if (chartLevel !== undefined) return atLeast(level, chartLevel);

  const authored = AUTHORED_ACTIONS[action];
  if (authored === undefined || resource.kind !== authored.kind) return false;
  return atLeast(level, authored.level) || (resource.authorId === userId && atLeast(level, "view"));
}

/**
 * Whether the principal may take the action on the resource (ARCHITECTURE.md section 6.2).
 *
 * Public links and embeds may only view their own chart (the token routes leave out history).
 * A members link applies the member's own rules, limited to reading and commenting on its chart,
 * and authors may change only their own comments through it.
 */
export function can(principal: Principal, action: PermissionAction, resource: Resource): boolean {
  if (principal.kind === "user") {
    return memberCan(principal.userId, principal.membership, action, resource);
  }
  const chart = chartOf(resource);
  if (principal.tokenType !== "members") {
    return (
      action === "chart.view" && resource.kind === "chart" && chart?.chartId === principal.chartId
    );
  }
  if (principal.user === null || !MEMBERS_LINK_ACTIONS.has(action)) return false;
  if (action === "workspace.read") {
    return memberCan(principal.user.userId, principal.user.membership, action, resource);
  }
  if (chart === null || chart.chartId !== principal.chartId) return false;
  if (action === "comment.editOwn" || action === "comment.deleteOwn") {
    if (resource.kind !== "comment" || resource.authorId !== principal.user.userId) return false;
    return memberCan(principal.user.userId, principal.user.membership, "chart.view", chart);
  }
  return memberCan(principal.user.userId, principal.user.membership, action, resource);
}
