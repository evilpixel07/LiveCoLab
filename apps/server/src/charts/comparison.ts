import {
  datasetColumnSchema,
  type ChartComparison,
  type ComparisonUpdatedPayload,
} from "@livecolab/shared";
import { z } from "zod";
import type { Db, DbClient } from "../db.js";
import { transformedOutput, type OutputCache } from "../datasets/output.js";
import { Prisma } from "../generated/prisma/client.js";
import { authorize } from "../permissions/guard.js";
import { chartRoom } from "../socket/chart-room.js";
import type { RealtimeServer } from "../socket/server.js";

// Dataset comparison (EXP-04): the second dataset a chart shows next to its own. The chart's
// config names it; its rows are read separately, with the reader's own `dataset.read`.

const storedColumnsSchema = z.array(datasetColumnSchema);
const storedConfigSchema = z.object({
  comparison: z.object({ datasetId: z.uuid() }).nullish(),
});

/**
 * The rooms of the charts that compare with this dataset. Read while holding the dataset's row
 * lock, which setting a comparison waits for, so no chart misses a change.
 */
export async function comparisonRooms(db: DbClient, datasetId: string): Promise<string[]> {
  const charts = await db.chart.findMany({
    where: {
      workspace: { datasets: { some: { id: datasetId } } },
      config: { path: ["comparison", "datasetId"], equals: datasetId },
    },
    select: { id: true },
  });
  return charts.map((chart) => chartRoom(chart.id));
}

/** Tells the charts that compare with a dataset to load it again. Call after commit. */
export function sendComparisonUpdated(
  io: RealtimeServer,
  rooms: string[],
  payload: ComparisonUpdatedPayload,
): void {
  if (rooms.length > 0) io.to(rooms).emit("comparison:updated", payload);
}

/**
 * The comparison dataset of a chart the caller may view, after its steps: null when the chart has
 * no comparison, and "unavailable" without any detail when the dataset is gone, is not in the
 * chart's workspace, or the caller may not read it (AC-EXP-04-2). Checked on every read, against
 * the records as stored now; the route has checked `chart.view` the same way.
 */
export async function readChartComparison(
  db: Db,
  outputCache: OutputCache,
  chart: { chartId: string; workspaceId: string },
  userId: string,
): Promise<ChartComparison | null> {
  return db.$transaction(
    async (tx) => {
      const stored = await tx.chart.findUnique({
        where: { id: chart.chartId },
        select: { config: true },
      });
      return readComparisonOf(tx, outputCache, chart.workspaceId, stored?.config, userId);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** The same for any settings of a chart in `workspaceId`, such as a version's. */
export async function readComparisonOf(
  tx: DbClient,
  outputCache: OutputCache,
  workspaceId: string,
  config: unknown,
  userId: string,
): Promise<ChartComparison | null> {
  const datasetId = storedConfigSchema.safeParse(config).data?.comparison?.datasetId;
  if (datasetId === undefined) return null;
  const resource = { kind: "dataset", workspaceId, datasetId } as const;
  const dataset = await tx.dataset.findFirst({
    where: { id: datasetId, workspaceId },
    select: { id: true, name: true, revision: true, columns: true, pipeline: true },
  });
  if (dataset === null || !(await authorize(tx, userId, "dataset.read", resource)).ok) {
    return { status: "unavailable" };
  }
  const columns = storedColumnsSchema.parse(dataset.columns);
  const readRows = async () =>
    (
      await tx.datasetRow.findMany({
        where: { datasetId },
        orderBy: [{ position: "asc" }, { rowId: "asc" }],
        select: { rowId: true, data: true },
      })
    ).map((row) => ({
      id: row.rowId,
      data: row.data as Record<string, string | number | boolean | null>,
    }));
  const { id, name, revision, pipeline } = dataset;
  const output = (await transformedOutput(
    outputCache,
    { id, revision, pipeline, columns },
    readRows,
  )) ?? { ok: true, columns, rows: await readRows() };
  return { status: "ok", datasetId, name, revision, output };
}
