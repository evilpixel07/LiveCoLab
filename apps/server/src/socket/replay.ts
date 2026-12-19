import type { ChartReplayPayload, ReplayedOp } from "@livecolab/shared";
import { SOURCE_STATUS_SELECT, sourceStatus } from "../connectors/status.js";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";

/** The revisions a rejoining client last confirmed. */
export interface ReplaySince {
  revision: number;
  datasetRevision: number;
}

type ScopeOps = { scope: "chart" | "dataset"; scopeId: string; after: number; upTo: number };

/**
 * The stored operations of one scope with revisions `after + 1` to `upTo`, in order, or null
 * unless every one of them is there. A revision that advanced without an operation row (a
 * future restore, import, or dataset rebind) leaves a hole, so the caller sends a snapshot.
 */
async function scopeOps(
  tx: Prisma.TransactionClient,
  { scope, scopeId, after, upTo }: ScopeOps,
): Promise<ReplayedOp[] | null> {
  if (upTo === after) return [];
  const rows = await tx.operation.findMany({
    where: { scope, scopeId, revision: { gt: after, lte: upTo } },
    orderBy: { revision: "asc" },
    select: {
      opId: true,
      scope: true,
      scopeId: true,
      revision: true,
      kind: true,
      target: true,
      value: true,
      authorId: true,
    },
  });
  if (rows.length !== upTo - after) return null;
  const ops: ReplayedOp[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.revision !== after + 1 + index) return null;
    ops.push({ ...row, revision: row.revision });
  }
  return ops;
}

/**
 * What a client rejoining with `since` missed (ARCHITECTURE.md section 5, step 5): the chart's
 * and its dataset's operations committed after `since`, read together in one repeatable-read
 * transaction. Null when a snapshot must be sent instead: the chart is gone, either revision is
 * ahead of the stored one, either scope is more than `retention` operations behind, or an
 * operation in either range is missing.
 *
 * Operation rows are kept past the window (their `opId`s still deduplicate resubmissions);
 * retention only limits how far back a replay reaches.
 */
export async function readChartReplay(
  db: Db,
  chartId: string,
  since: ReplaySince,
  retention: number,
): Promise<Omit<ChartReplayPayload, "chartId"> | null> {
  return db.$transaction(
    async (tx) => {
      const chart = await tx.chart.findUnique({
        where: { id: chartId },
        select: {
          revision: true,
          datasetId: true,
          dataset: { select: { revision: true, apiSource: { select: SOURCE_STATUS_SELECT } } },
        },
      });
      if (chart === null) return null;
      const revision = chart.revision;
      const datasetRevision = chart.dataset.revision;
      const chartBehind = revision - since.revision;
      const datasetBehind = datasetRevision - since.datasetRevision;
      if (chartBehind < 0 || datasetBehind < 0) return null;
      if (chartBehind > retention || datasetBehind > retention) return null;
      const chartOps = await scopeOps(tx, {
        scope: "chart",
        scopeId: chartId,
        after: since.revision,
        upTo: revision,
      });
      if (chartOps === null) return null;
      const datasetOps = await scopeOps(tx, {
        scope: "dataset",
        scopeId: chart.datasetId,
        after: since.datasetRevision,
        upTo: datasetRevision,
      });
      if (datasetOps === null) return null;
      const { apiSource } = chart.dataset;
      const source = apiSource === null ? null : sourceStatus(apiSource);
      return { chartOps, datasetOps, revision, datasetRevision, source };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
