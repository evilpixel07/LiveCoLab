import { effectiveChartLevel, type ChartResource, type Membership } from "@livecolab/shared";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";

/**
 * The chart snapshot that `GET /api/charts/:id` returns and `chart:snapshot` sends: config and
 * revision, the dataset's revision, columns, and rows in order, and the caller's level. Read in
 * one repeatable-read transaction so the parts match. Null when the chart was deleted after the
 * caller's access was checked.
 */
export async function readChartSnapshot(db: Db, resource: ChartResource, membership: Membership) {
  const snapshot = await db.$transaction(
    async (tx) => {
      const chart = await tx.chart.findUnique({
        where: { id: resource.chartId },
        select: {
          id: true,
          workspaceId: true,
          title: true,
          type: true,
          config: true,
          revision: true,
          updatedAt: true,
          dataset: {
            select: { id: true, name: true, revision: true, columns: true, readOnly: true },
          },
        },
      });
      if (chart === null) return null;
      const rows = await tx.datasetRow.findMany({
        where: { datasetId: chart.dataset.id },
        orderBy: [{ position: "asc" }, { rowId: "asc" }],
        select: { rowId: true, data: true },
      });
      return { chart, rows };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (snapshot === null) return null;
  const { chart, rows } = snapshot;
  return {
    chart: {
      id: chart.id,
      workspaceId: chart.workspaceId,
      title: chart.title,
      type: chart.type,
      dataset: { id: chart.dataset.id, name: chart.dataset.name, readOnly: chart.dataset.readOnly },
      updatedAt: chart.updatedAt,
    },
    config: chart.config,
    revision: chart.revision,
    datasetRevision: chart.dataset.revision,
    columns: chart.dataset.columns,
    rows: rows.map((row) => ({ id: row.rowId, data: row.data })),
    level: effectiveChartLevel(membership, resource, resource.override),
  };
}

export type ChartSnapshot = NonNullable<Awaited<ReturnType<typeof readChartSnapshot>>>;
