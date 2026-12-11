import type { ChartOverrideLevel, ChartResource } from "@livecolab/shared";
import { z } from "zod";
import type { Db, DbClient } from "../db.js";
import type { ResourceLoader } from "../permissions/guard.js";

const chartParamsSchema = z.strictObject({ id: z.uuid() });

/**
 * The user's per-chart overrides on the given charts, by chart ID.
 *
 * Overrides are not stored yet: the `ChartAccess` table arrives with restricted charts and
 * per-chart access, and replaces this body with a lookup of `userId`'s rows for `chartIds`.
 * Until then no member has an override on any chart, so the empty map is the stored state, not
 * a default. Every chart loader and chart list must read overrides through this function for
 * the guard's caller, so that lookup then applies everywhere and no caller-blind loader can fill
 * in "no override" for a member who has a lower one (an editor with a `view` override).
 */
export async function chartOverrides(
  _db: DbClient,
  _userId: string,
  _chartIds: readonly string[],
): Promise<ReadonlyMap<string, ChartOverrideLevel>> {
  return new Map();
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
