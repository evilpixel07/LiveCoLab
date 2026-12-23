import type { ChartOverrideLevel, ChartResource } from "@livecolab/shared";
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

/** Loads the chart named by the `:id` route parameter for the guard's caller. */
export function chartLoader(db: Db): ResourceLoader<ChartResource> {
  return async (request, caller) => {
    const params = chartParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    return loadChartResource(db, params.data.id, caller.user.id);
  };
}
