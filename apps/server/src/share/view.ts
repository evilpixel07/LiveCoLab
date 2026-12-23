import {
  can,
  filterRows,
  shareTokenSchema,
  type ChartResource,
  type FilterCondition,
  type SharedChart,
  type TokenPrincipal,
} from "@livecolab/shared";
import { loadChartResource } from "../charts/access.js";
import { readChartSnapshot, type ChartSnapshot } from "../charts/snapshot.js";
import type { OutputCache } from "../datasets/output.js";
import type { Db } from "../db.js";
import { activeShareLink, hashShareToken } from "./model.js";

// What a share link or embed opens (COL-05, SEC-03, SEC-09, PRD D62): one chart, read-only, cut
// down to what drawing it needs.

export interface OpenedLink {
  linkId: string;
  chart: ChartResource;
  /** Null: works until it is revoked. */
  expiresAt: Date | null;
  /** The signed-in member a members link was opened by; null for a public link. */
  userId: string | null;
}

/**
 * `gone`: unknown, revoked, or expired, all alike. `unauthenticated`: a members link without a
 * session. `forbidden`: a members link opened by someone who may not view the chart.
 */
export type LinkRefusal = "gone" | "unauthenticated" | "forbidden";

/**
 * Opens the link a token is for, as the records are now: `chart.view` with `can()` on the stored
 * chart. `currentUser` is asked only for a members link; a public link ignores who is signed in.
 */
export async function openShareLink(
  db: Db,
  token: unknown,
  currentUser: () => Promise<string | null>,
): Promise<OpenedLink | LinkRefusal> {
  const parsed = shareTokenSchema.safeParse(token);
  if (!parsed.success) return "gone";
  const link = await db.shareLink.findFirst({
    where: { tokenHash: hashShareToken(parsed.data), ...activeShareLink(new Date()) },
    select: {
      id: true,
      type: true,
      audience: true,
      expiresAt: true,
      chart: { select: { id: true, workspaceId: true, restricted: true } },
    },
  });
  if (link === null) return "gone";
  const { id: chartId, workspaceId, restricted } = link.chart;
  const opened = { linkId: link.id, expiresAt: link.expiresAt };
  if (link.audience === "public") {
    const chart = { kind: "chart", chartId, workspaceId, restricted, override: null } as const;
    const tokenType = link.type === "embed" ? "embed" : "public";
    const principal: TokenPrincipal = { kind: "token", tokenType, chartId, user: null };
    return can(principal, "chart.view", chart) ? { ...opened, chart, userId: null } : "forbidden";
  }
  const userId = await currentUser();
  if (userId === null) return "unauthenticated";
  const chart = await loadChartResource(db, chartId, userId);
  if (chart === null) return "gone";
  const membership = await db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId: chart.workspaceId, userId } },
    select: { workspaceId: true, role: true },
  });
  const principal: TokenPrincipal = {
    kind: "token",
    tokenType: "members",
    chartId,
    user: { userId, membership },
  };
  return can(principal, "chart.view", chart) ? { ...opened, chart, userId } : "forbidden";
}

/**
 * Names a state of a chart: every change to the chart, its data, or which dataset it uses
 * advances one of the two.
 */
export function viewVersion(chart: { revision: number; datasetRevision: number }): string {
  return `${chart.revision}.${chart.datasetRevision}`;
}

/** Settings that draw the chart. Filters and the comparison are left out on purpose. */
const DRAWN_SETTINGS = ["axes", "bar", "colorScheme", "encoding", "heatmap", "legend"];

interface StoredConfig {
  encoding?: Partial<Record<"x" | "series" | "value", string | null>> & { y?: string[] };
  filters?: { shared?: FilterCondition[] };
}

/**
 * The part of a chart its link shows: the settings that draw it, and the rows its shared filters
 * let through, with only the columns it plots and without their IDs. That the data is filtered is
 * said, not how. Nothing about people, the dataset, its steps, or a comparison is included.
 */
export function toSharedChart(snapshot: ChartSnapshot): SharedChart {
  const { chart, output, rows, config: stored } = snapshot;
  const config = (stored ?? {}) as StoredConfig;
  const { encoding } = config;
  const plotted = new Set(
    [encoding?.x, encoding?.series, encoding?.value, ...(encoding?.y ?? [])].filter(
      (id) => typeof id === "string",
    ),
  );
  const failed = output?.ok === false;
  const table = output?.ok
    ? output
    : {
        columns: snapshot.columns as SharedChart["columns"],
        rows: failed ? [] : (rows ?? []),
      };
  const shown = filterRows(table, config.filters?.shared ?? []);
  const columns = table.columns.filter((column) => plotted.has(column.id));
  return {
    title: chart.title,
    type: chart.type,
    config: Object.fromEntries(
      Object.entries(config).filter(([setting]) => DRAWN_SETTINGS.includes(setting)),
    ),
    columns,
    rows: shown.map((row, index) => ({
      id: String(index),
      data: Object.fromEntries(columns.map(({ id }) => [id, row.data[id] ?? null])),
    })),
    failed,
    filtered: shown.length < table.rows.length,
    version: viewVersion(snapshot),
  };
}

/** The chart as its links show it now; null once it is deleted. */
export async function readSharedChart(
  db: Db,
  outputCache: OutputCache,
  chart: ChartResource,
): Promise<SharedChart | null> {
  const snapshot = await readChartSnapshot(db, outputCache, chart, null);
  return snapshot === null ? null : toSharedChart(snapshot);
}
