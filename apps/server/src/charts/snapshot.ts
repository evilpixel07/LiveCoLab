import {
  datasetColumnSchema,
  effectiveChartLevel,
  type ChartResource,
  type Membership,
} from "@livecolab/shared";
import { z } from "zod";
import type { Db } from "../db.js";
import { transformedOutput, type OutputCache } from "../datasets/output.js";
import { Prisma } from "../generated/prisma/client.js";

const storedColumnsSchema = z.array(datasetColumnSchema);

/**
 * The chart snapshot that `GET /api/charts/:id` returns and `chart:snapshot` sends: config and
 * revision, the dataset's revision, columns, and rows in order, its transformation steps and
 * their output (from `outputCache` when computed before; D43), and the caller's level. Read in
 * one repeatable-read transaction so the parts match. Null when the chart was deleted after the
 * caller's access was checked.
 */
export async function readChartSnapshot(
  db: Db,
  outputCache: OutputCache,
  resource: ChartResource,
  membership: Membership,
) {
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
            select: {
              id: true,
              name: true,
              revision: true,
              columns: true,
              readOnly: true,
              pipeline: true,
              pipelineVersion: true,
            },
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
  const dataRows = rows.map((row) => ({
    id: row.rowId,
    data: row.data as Record<string, string | number | boolean | null>,
  }));
  const { dataset } = chart;
  const output = transformedOutput(outputCache, {
    id: dataset.id,
    revision: dataset.revision,
    pipeline: dataset.pipeline,
    columns: storedColumnsSchema.parse(dataset.columns),
    rows: dataRows,
  });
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
    rows: dataRows,
    pipeline: dataset.pipeline,
    pipelineVersion: dataset.pipelineVersion,
    output,
    level: effectiveChartLevel(membership, resource, resource.override),
  };
}

export type ChartSnapshot = NonNullable<Awaited<ReturnType<typeof readChartSnapshot>>>;
