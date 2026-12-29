import type { ChartOverrideLevel, ChartResource, Membership } from "@livecolab/shared";
import { z } from "zod";
import type { Db, DbClient } from "../db.js";
import type { ResourceLoader } from "../permissions/guard.js";

// Routes below a chart have more parameters, such as a version's number, and check those themselves.
const chartParamsSchema = z.object({ id: z.uuid() });

/**
 * The user's stored per-chart overrides (`chart_access`) on the given charts, by chart ID.
 * Every chart loader and chart list reads overrides through this function for the guard's
 * caller, so no caller-blind loader can fill in "no override" for a member who has a lower one
 * (an editor with a `view` override).
 */
export async function chartOverrides(
  db: DbClient,
  userId: string,
  chartIds: readonly string[],
): Promise<ReadonlyMap<string, ChartOverrideLevel>> {
  if (chartIds.length === 0) return new Map();
  const rows = await db.chartAccess.findMany({
    where: { userId, chartId: { in: [...chartIds] } },
    select: { chartId: true, level: true },
  });
  return new Map(rows.map((row) => [row.chartId, row.level]));
}

/**
 * Loads a chart with its stored workspace and restricted flag, and `userId`'s override on it,
 * or null when no such chart exists. HTTP routes and socket events both load charts this way.
 */
export async function loadChartResource(
  db: DbClient,
  chartId: string,
  userId: string,
): Promise<ChartResource | null> {
  const chart = await db.chart.findUnique({
    where: { id: chartId },
    select: { id: true, workspaceId: true, restricted: true },
  });
  if (chart === null) return null;
  const overrides = await chartOverrides(db, userId, [chart.id]);
  return {
    kind: "chart",
    workspaceId: chart.workspaceId,
    chartId: chart.id,
    restricted: chart.restricted,
    override: overrides.get(chart.id) ?? null,
  };
}

/** What decides whether a user may act on a chart, as stored. */
export interface ChartStanding {
  resource: ChartResource;
  /** Their role in the chart's workspace; null when they are not a member. */
  role: Membership["role"] | null;
  datasetId: string;
}

/** `loadChartResource` with the user's role and the chart's dataset, all in one query. */
export async function loadChartStanding(
  db: DbClient,
  chartId: string,
  userId: string,
): Promise<ChartStanding | null> {
  const [found] = await db.$queryRaw<
    {
      workspace_id: string;
      dataset_id: string;
      restricted: boolean;
      role: Membership["role"] | null;
      override: ChartOverrideLevel | null;
    }[]
  >`
    SELECT c.workspace_id, c.dataset_id, c.restricted, m.role::text AS role,
      a.level::text AS override
    FROM charts AS c
    LEFT JOIN memberships AS m ON m.workspace_id = c.workspace_id AND m.user_id = ${userId}::uuid
    LEFT JOIN chart_access AS a ON a.chart_id = c.id AND a.user_id = ${userId}::uuid
    WHERE c.id = ${chartId}::uuid`;
  if (found === undefined) return null;
  return {
    resource: {
      kind: "chart",
      workspaceId: found.workspace_id,
      chartId,
      restricted: found.restricted,
      override: found.override,
    },
    role: found.role,
    datasetId: found.dataset_id,
  };
}

/** Loads the chart named by the `:id` route parameter for the guard's caller. */
export function chartLoader(db: Db): ResourceLoader<ChartResource> {
  return async (request, caller) => {
    const params = chartParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    return loadChartResource(db, params.data.id, caller.user.id);
  };
}
