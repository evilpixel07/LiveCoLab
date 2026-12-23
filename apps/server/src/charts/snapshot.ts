import {
  datasetColumnSchema,
  effectiveChartLevel,
  type ChartResource,
  type Membership,
} from "@livecolab/shared";
import { z } from "zod";
import { SOURCE_STATUS_SELECT, sourceStatus } from "../connectors/status.js";
import type { Db } from "../db.js";
import { transformedOutput, type OutputCache } from "../datasets/output.js";
import { Prisma } from "../generated/prisma/client.js";

const storedColumnsSchema = z.array(datasetColumnSchema);

/**
 * The chart snapshot that `GET /api/charts/:id` returns and `chart:snapshot` sends: config and
 * revision, the dataset's revision and columns, its transformation steps, and the caller's level
 * (D43). A dataset without steps comes with its rows in order (`output` null); one with steps
 * comes with their `output` only (`rows` null), from `outputCache` when computed before, and an
 * editor loads the raw rows separately (`GET /api/datasets/:id/rows`). Read in one
 * repeatable-read transaction so the parts match. Null when the chart was deleted after the
 * caller's access was checked.
 */
export async function readChartSnapshot(
  db: Db,
  outputCache: OutputCache,
  resource: ChartResource,
  /** Null for viewers of a share link, who have no level (`share/view.ts`). */
  membership: Membership | null,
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
              apiSource: { select: SOURCE_STATUS_SELECT },
            },
          },
        },
      });
      if (chart === null) return null;
      const { dataset } = chart;
      const readRows = async () =>
        (
          await tx.datasetRow.findMany({
            where: { datasetId: dataset.id },
            orderBy: [{ position: "asc" }, { rowId: "asc" }],
            select: { rowId: true, data: true },
          })
        ).map((row) => ({
          id: row.rowId,
          data: row.data as Record<string, string | number | boolean | null>,
        }));
      // In the same snapshot as the revision, so a cache entry always matches its rows.
      const output = await transformedOutput(
        outputCache,
        {
          id: dataset.id,
          revision: dataset.revision,
          pipeline: dataset.pipeline,
          columns: storedColumnsSchema.parse(dataset.columns),
        },
        readRows,
      );
      return { chart, output, rows: output === null ? await readRows() : null };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (snapshot === null) return null;
  const { chart, rows, output } = snapshot;
  const { dataset } = chart;
  return {
    chart: {
      id: chart.id,
      workspaceId: chart.workspaceId,
      title: chart.title,
      type: chart.type,
      dataset: {
        id: dataset.id,
        name: dataset.name,
        readOnly: dataset.readOnly,
        source: dataset.apiSource === null ? null : sourceStatus(dataset.apiSource),
      },
      updatedAt: chart.updatedAt,
    },
    config: chart.config,
    revision: chart.revision,
    datasetRevision: chart.dataset.revision,
    columns: chart.dataset.columns,
    rows,
    pipeline: dataset.pipeline,
    pipelineVersion: dataset.pipelineVersion,
    output,
    level: effectiveChartLevel(membership, resource, resource.override),
  };
}

export type ChartSnapshot = NonNullable<Awaited<ReturnType<typeof readChartSnapshot>>>;
