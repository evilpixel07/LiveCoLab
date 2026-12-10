import { describe, expect, it } from "vitest";
import type { WorkspaceRole } from "../workspaces.js";
import {
  PERMISSION_ACTIONS,
  can,
  effectiveChartLevel,
  type AuthoredResource,
  type ChartLevel,
  type ChartOverrideLevel,
  type ChartResource,
  type PermissionAction,
  type Principal,
  type Resource,
} from "./index.js";

// The permission matrix of ARCHITECTURE.md section 6.2, copied cell by cell. Cells:
//   yes / no      always or never
//   na            does not apply; the role column decides
//   member        any member of the workspace
//   view          effective chart level at least view
//   edit          effective chart level edit (or manage)
//   author        the caller wrote it, and can still view the chart
//   editOrAuthor  edit, or author
//   ownChart      the link's own chart only
type Cell =
  "yes" | "no" | "na" | "member" | "view" | "edit" | "author" | "editOrAuthor" | "ownChart";
type Row = [
  viewer: Cell,
  editor: Cell,
  admin: Cell,
  overrideView: Cell,
  overrideEdit: Cell,
  publicLink: Cell,
  membersLink: Cell,
];

const EDIT: Row = ["edit", "edit", "yes", "no", "yes", "no", "no"];
const ADMIN_CHART: Row = ["no", "no", "yes", "no", "no", "no", "no"];
const ADMIN_WORKSPACE: Row = ["no", "no", "yes", "na", "na", "no", "no"];
const EDITOR_WORKSPACE: Row = ["no", "yes", "yes", "na", "na", "no", "no"];
const ANY_MEMBER: Row = ["yes", "yes", "yes", "na", "na", "no", "no"];
const COMMENT_OWN: Row = ["author", "author", "yes", "author", "author", "no", "author"];
const ANNOTATE: Row = ["view", "view", "yes", "yes", "yes", "no", "view"];

const MATRIX: Record<PermissionAction, Row> = {
  "workspace.read": ["yes", "yes", "yes", "na", "na", "no", "member"],
  "workspace.manage": ADMIN_WORKSPACE,
  "member.manage": ADMIN_WORKSPACE,
  "chart.create": EDITOR_WORKSPACE,
  "chart.view": ["view", "view", "yes", "yes", "yes", "ownChart", "view"],
  "chart.edit": EDIT,
  "version.saveNamed": EDIT,
  "version.restore": EDIT,
  "chart.manageAccess": ADMIN_CHART,
  "chart.delete": ADMIN_CHART,
  "share.manage": ADMIN_CHART,
  "annotation.create": ANNOTATE,
  "comment.create": ANNOTATE,
  "comment.editOwn": COMMENT_OWN,
  "comment.deleteOwn": COMMENT_OWN,
  "annotation.resolve": ["author", "editOrAuthor", "yes", "author", "yes", "no", "no"],
  "dataset.read": ANY_MEMBER,
  "dataset.import": EDITOR_WORKSPACE,
  "dataset.pipeline": EDITOR_WORKSPACE,
  "dataset.duplicate": EDITOR_WORKSPACE,
  "apiSource.create": EDITOR_WORKSPACE,
  "apiSource.refresh": EDITOR_WORKSPACE,
  "dataset.replace": EDITOR_WORKSPACE,
  "dataset.delete": ADMIN_WORKSPACE,
  "chat.read": ANY_MEMBER,
  "chat.send": ANY_MEMBER,
  "presence.read": ["view", "view", "yes", "yes", "yes", "no", "no"],
  "presence.cursor": ["view", "view", "yes", "yes", "yes", "no", "no"],
};

// Effective chart levels of ARCHITECTURE.md section 6.1, written out for every role, override,
// and restricted flag.
type Override = ChartOverrideLevel | null;
const LEVELS: [WorkspaceRole, Override, boolean, ChartLevel][] = [
  ["viewer", null, false, "view"],
  ["viewer", null, true, "none"],
  ["viewer", "view", false, "view"],
  ["viewer", "view", true, "view"],
  ["viewer", "edit", false, "edit"],
  ["viewer", "edit", true, "edit"],
  ["editor", null, false, "edit"],
  ["editor", null, true, "none"],
  ["editor", "view", false, "view"],
  ["editor", "view", true, "view"],
  ["editor", "edit", false, "edit"],
  ["editor", "edit", true, "edit"],
  ["admin", null, false, "manage"],
  ["admin", null, true, "manage"],
  ["admin", "view", false, "manage"],
  ["admin", "view", true, "manage"],
  ["admin", "edit", false, "manage"],
  ["admin", "edit", true, "manage"],
];

function levelOf(role: WorkspaceRole, override: Override, restricted: boolean): ChartLevel {
  const row = LEVELS.find(([r, o, f]) => r === role && o === override && f === restricted);
  if (row === undefined) throw new Error("missing level row");
  return row[3];
}

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const OTHER_WORKSPACE = "22222222-2222-4222-8222-222222222222";
const CHART = "33333333-3333-4333-8333-333333333333";
const OTHER_CHART = "44444444-4444-4444-8444-444444444444";
const ME = "55555555-5555-4555-8555-555555555555";
const SOMEONE_ELSE = "66666666-6666-4666-8666-666666666666";

const ROLES: (WorkspaceRole | null)[] = [null, "viewer", "editor", "admin"];
const OVERRIDES: Override[] = [null, "view", "edit"];
const TOKEN_TYPES = ["none", "public", "embed", "members"] as const;
type TokenType = (typeof TOKEN_TYPES)[number];

interface Case {
  role: WorkspaceRole | null;
  override: Override;
  restricted: boolean;
  token: TokenType;
  authorIsMe: boolean;
}

function allCases(): Case[] {
  const cases: Case[] = [];
  for (const role of ROLES)
    for (const override of OVERRIDES)
      for (const restricted of [false, true])
        for (const token of TOKEN_TYPES)
          for (const authorIsMe of [true, false])
            cases.push({ role, override, restricted, token, authorIsMe });
  return cases;
}

function principalFor(c: Case, linkChart = CHART): Principal {
  const membership = c.role === null ? null : { workspaceId: WORKSPACE, role: c.role };
  if (c.token === "none") return { kind: "user", userId: ME, membership };
  const user = c.token === "members" ? { userId: ME, membership } : null;
  return { kind: "token", tokenType: c.token, chartId: linkChart, user };
}

function chartFor(c: Case): ChartResource {
  return {
    kind: "chart",
    workspaceId: WORKSPACE,
    chartId: CHART,
    restricted: c.restricted,
    override: c.override,
  };
}

/** The resources an action is checked on in the matrix. */
function resourcesFor(action: PermissionAction, c: Case): Resource[] {
  const chart = chartFor(c);
  const authorId = c.authorIsMe ? ME : SOMEONE_ELSE;
  if (action === "comment.editOwn" || action === "comment.deleteOwn") {
    return [{ kind: "comment", chart, authorId }];
  }
  if (action === "annotation.resolve") return [{ kind: "annotation", chart, authorId }];
  if (MATRIX[action][3] === "na") {
    // Workspace-level actions give the same answer on the workspace, a dataset, and any chart,
    // whatever the chart's restriction or the caller's override.
    return [
      { kind: "workspace", workspaceId: WORKSPACE },
      { kind: "dataset", workspaceId: WORKSPACE, datasetId: CHART },
      chart,
    ];
  }
  return [chart];
}

function column(row: Row, c: Case): Cell {
  if (c.token === "public" || c.token === "embed") return row[5];
  if (c.token === "members") return row[6];
  if (c.role === "admin") return row[2];
  if (c.override !== null && row[3] !== "na") return c.override === "view" ? row[3] : row[4];
  return c.role === "editor" ? row[1] : row[0];
}

function expected(action: PermissionAction, c: Case): boolean {
  const cell = column(MATRIX[action], c);
  if (cell === "ownChart") return true;
  if (c.role === null) return false;
  const level = levelOf(c.role, c.override, c.restricted);
  const canView = level !== "none";
  const canEdit = level === "edit" || level === "manage";
  switch (cell) {
    case "yes":
    case "member":
      return true;
    case "no":
    case "na":
      return false;
    case "view":
      return canView;
    case "edit":
      return canEdit;
    case "author":
      return c.authorIsMe && canView;
    case "editOrAuthor":
      return canEdit || (c.authorIsMe && canView);
  }
}

function label(action: PermissionAction, c: Case, resource: Resource): string {
  return `${action} on ${resource.kind}: ${JSON.stringify(c)}`;
}

describe("effectiveChartLevel", () => {
  it.each(LEVELS)(
    "%s with override %s, restricted %s → %s",
    (role, override, restricted, level) => {
      const chart = { workspaceId: WORKSPACE, restricted };
      expect(effectiveChartLevel({ workspaceId: WORKSPACE, role }, chart, override)).toBe(level);
    },
  );

  it("is none for non-members and members of another workspace", () => {
    for (const override of OVERRIDES) {
      for (const restricted of [false, true]) {
        const chart = { workspaceId: WORKSPACE, restricted };
        expect(effectiveChartLevel(null, chart, override)).toBe("none");
        const elsewhere = { workspaceId: OTHER_WORKSPACE, role: "admin" } as const;
        expect(effectiveChartLevel(elsewhere, chart, override)).toBe("none");
      }
    }
  });
});

describe("can", () => {
  it("lists exactly the matrix actions", () => {
    expect([...PERMISSION_ACTIONS].sort()).toEqual(Object.keys(MATRIX).sort());
  });

  it("matches the matrix for every action, role, override, restricted flag, and token type", () => {
    let checked = 0;
    for (const action of PERMISSION_ACTIONS) {
      for (const c of allCases()) {
        for (const resource of resourcesFor(action, c)) {
          expect(can(principalFor(c), action, resource), label(action, c, resource)).toBe(
            expected(action, c),
          );
          checked += 1;
        }
      }
    }
    // 4 roles × 3 overrides × 2 flags × 4 token types × 2 authors = 192 cases, for 14 chart and
    // authored actions on one resource and 14 workspace actions on three.
    expect(checked).toBe(192 * (14 + 14 * 3));
  });

  it("denies every action on another workspace's resources, even to its admins elsewhere", () => {
    for (const action of PERMISSION_ACTIONS) {
      for (const c of allCases()) {
        if (c.role === null) continue;
        const other: Resource[] = resourcesFor(action, c).map((resource) => {
          if (resource.kind === "annotation" || resource.kind === "comment") {
            return { ...resource, chart: { ...resource.chart, workspaceId: OTHER_WORKSPACE } };
          }
          return { ...resource, workspaceId: OTHER_WORKSPACE };
        });
        for (const resource of other) {
          // A public link names its chart by ID, which is unique across workspaces.
          if (c.token === "public" || c.token === "embed") continue;
          expect(can(principalFor(c), action, resource), label(action, c, resource)).toBe(false);
        }
      }
    }
  });

  it("gives a share link or embed nothing on a chart other than its own", () => {
    for (const action of PERMISSION_ACTIONS) {
      for (const c of allCases()) {
        if (c.token === "none") continue;
        for (const resource of resourcesFor(action, c)) {
          const allowed = can(principalFor(c, OTHER_CHART), action, resource);
          // Only workspace.read through a members link does not depend on the chart.
          const expectation =
            action === "workspace.read" && c.token === "members" && c.role !== null;
          expect(allowed, label(action, c, resource)).toBe(expectation);
        }
      }
    }
  });

  it("denies chart and authored actions on resources that are not charts or of the wrong kind", () => {
    const membership = { workspaceId: WORKSPACE, role: "admin" } as const;
    const admin: Principal = { kind: "user", userId: ME, membership };
    const workspace: Resource = { kind: "workspace", workspaceId: WORKSPACE };
    const chart = chartFor({
      role: "admin",
      override: null,
      restricted: false,
      token: "none",
      authorIsMe: true,
    });
    const annotation: AuthoredResource = { kind: "annotation", chart, authorId: ME };
    expect(can(admin, "chart.view", workspace)).toBe(false);
    expect(can(admin, "comment.editOwn", chart)).toBe(false);
    expect(can(admin, "comment.editOwn", annotation)).toBe(false);
    expect(can(admin, "annotation.resolve", { ...annotation, kind: "comment" })).toBe(false);
  });
});
