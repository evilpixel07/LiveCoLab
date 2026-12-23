import {
  DATASET_NAME_MAX_LENGTH,
  type AnnotationSummary,
  type ChartResource,
  type RestorePlan,
  type VersionCreatedPayload,
  type VersionEntry,
} from "@livecolab/shared";
import { reattachAnnotations, sendAnnotationsUpdated } from "../annotations/model.js";
import { loadChartResource } from "../charts/access.js";
import type { Db, DbClient } from "../db.js";
import {
  readDatasetSnapshot,
  writeDatasetSnapshot,
  type DatasetSnapshotContent,
} from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot, OrderedDelivery } from "../ops/ordered-delivery.js";
import { authorize } from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { chartRoom } from "../socket/chart-room.js";
import type { RealtimeServer } from "../socket/server.js";
import { sendVersionsCreated } from "./checkpoints.js";
import { ENTRY_SELECT, toEntries } from "./history.js";
import { viewersChanged } from "../share/live.js";
import { forceVersions, lockChart, markChanged, saveVersion } from "./model.js";

// Restoring a version (COL-04, ARCHITECTURE.md section 12, PRD D1 and D60). Only the restored
// chart ever changes: its data goes back into its dataset when no other chart uses that, and
// into a copy otherwise.

const NOT_FOUND = { error: "not_found" } as const;

/** What happens to the data, and the other charts on the version's dataset, bound or comparing. */
async function planData(
  db: DbClient,
  chart: { chartId: string; workspaceId: string },
  version: { datasetId: string; datasetRevision: number },
) {
  const { datasetId } = version;
  const dataset = await db.dataset.findUniqueOrThrow({
    where: { id: datasetId },
    select: { name: true, revision: true, readOnly: true },
  });
  const others = await db.chart.findMany({
    where: {
      workspaceId: chart.workspaceId,
      id: { not: chart.chartId },
      OR: [{ datasetId }, { config: { path: ["comparison", "datasetId"], equals: datasetId } }],
    },
    orderBy: [{ title: "asc" }, { id: "asc" }],
    select: { id: true, title: true },
  });
  let data: RestorePlan["data"];
  if (dataset.revision === version.datasetRevision) data = "keep";
  else data = others.length > 0 || dataset.readOnly ? "copy" : "replace";
  return { data, dataset, others };
}

/** What restoring version `number` would do now; null when there is no such version. */
export async function readRestorePlan(
  db: Db,
  chart: ChartResource,
  number: number,
  userId: string,
): Promise<RestorePlan | null> {
  const version = await db.chartVersion.findUnique({
    where: { chartId_number: { chartId: chart.chartId, number } },
    select: { datasetId: true, datasetRevision: true },
  });
  if (version === null) return null;
  const { data, dataset, others } = await planData(db, chart, version);
  const otherCharts = [];
  for (const other of others) {
    const resource = await loadChartResource(db, other.id, userId);
    if (resource !== null && (await authorize(db, userId, "chart.view", resource)).ok) {
      otherCharts.push(other);
    }
  }
  return {
    data,
    datasetName: dataset.name,
    publicSource: dataset.readOnly,
    otherCharts,
    hiddenCharts: others.length - otherCharts.length,
  };
}

const ROW_BATCH = 2_000;

async function insertRows(
  tx: Prisma.TransactionClient,
  datasetId: string,
  { rows }: DatasetSnapshotContent,
): Promise<void> {
  for (let start = 0; start < rows.length; start += ROW_BATCH) {
    await tx.datasetRow.createMany({
      data: rows.slice(start, start + ROW_BATCH).map(({ id, position, data }) => ({
        datasetId,
        rowId: id,
        position,
        data: data as Prisma.InputJsonObject,
      })),
    });
  }
}

/** Writes the version's data where `plan` says; returns the dataset the chart uses from now on. */
async function restoreData(
  tx: Prisma.TransactionClient,
  version: Prisma.ChartVersionGetPayload<object>,
  workspaceId: string,
  plan: Awaited<ReturnType<typeof planData>>,
): Promise<string> {
  const { datasetId, datasetRevision } = version;
  if (plan.data === "keep") return datasetId;
  const snapshot = await readDatasetSnapshot(tx, datasetId, datasetRevision);
  // The database keeps a version's snapshot for as long as the version.
  if (snapshot === null) throw new Error("version without its data");
  const content = {
    columns: snapshot.columns as Prisma.InputJsonValue,
    pipeline: version.pipeline as Prisma.InputJsonValue,
    rowCount: snapshot.rows.length,
  };
  if (plan.data === "replace") {
    const revision = plan.dataset.revision + 1;
    await tx.datasetRow.deleteMany({ where: { datasetId } });
    await insertRows(tx, datasetId, snapshot);
    await tx.dataset.update({
      where: { id: datasetId },
      data: {
        ...content,
        revision,
        lastRestoreRevision: revision,
        // A save of steps that started before the restore is refused.
        pipelineVersion: { increment: 1 },
      },
    });
    await writeDatasetSnapshot(tx, datasetId, "restore");
    return datasetId;
  }
  // Rows and columns keep their IDs, so the settings and comments still name them.
  const suffix = ` (version ${version.number})`;
  const copy = await tx.dataset.create({
    data: {
      ...content,
      workspaceId,
      name: plan.dataset.name.slice(0, DATASET_NAME_MAX_LENGTH - suffix.length) + suffix,
      sourceType: "copy",
    },
    select: { id: true },
  });
  await insertRows(tx, copy.id, snapshot);
  await writeDatasetSnapshot(tx, copy.id, "restore");
  return copy.id;
}

/** A restore may write a dataset of the largest size and snapshot two. */
const RESTORE_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 60_000 } as const;

/**
 * Restores version `number` for everyone, in one transaction: a forced version of the chart as it
 * is, then the version's title, type, settings, and data as a new revision, its comments fitted to
 * that data, and a `restore` version. `version.restore` is checked again under the locks, which is
 * the check that counts. After commit the chart's room gets the new versions, `chart:restored`,
 * and the comments that changed; no other chart's room gets anything.
 */
export async function restoreVersion(
  { db, io, delivery }: { db: Db; io: RealtimeServer; delivery: OrderedDelivery },
  chartId: string,
  number: number,
  user: { id: string; displayName: string },
): Promise<VersionEntry> {
  const scopeKey = `chart:${chartId}`;
  const held: { slot?: DeliverySlot; ended?: boolean } = {};
  let done: { entry: VersionEntry; created: VersionCreatedPayload[]; notes: AnnotationSummary[] };
  try {
    done = await db.$transaction(async (tx) => {
      const version = await tx.chartVersion.findUnique({
        where: { chartId_number: { chartId, number } },
      });
      const found = await tx.chart.findUnique({
        where: { id: chartId },
        select: { datasetId: true },
      });
      if (version === null || found === null) throw new Refused(404, NOT_FOUND);
      // Datasets before the chart, as every checkpoint does, and in one order. FOR UPDATE also
      // holds back a chart about to bind to or compare with them, so "no other chart" stays true.
      const datasetIds = [...new Set([version.datasetId, found.datasetId])].sort();
      for (const id of datasetIds) {
        await tx.$queryRaw`SELECT 1 FROM datasets WHERE id = ${id}::uuid FOR UPDATE`;
      }
      const locked = await lockChart(tx, chartId);
      const chart = locked === null ? null : await loadChartResource(tx, chartId, user.id);
      if (locked === null || chart === null) throw new Refused(404, NOT_FOUND);
      const access = await authorize(tx, user.id, "version.restore", chart);
      if (!access.ok) {
        throw access.reason === "forbidden"
          ? new Refused(403, { error: "forbidden" })
          : new Refused(404, NOT_FOUND);
      }
      if (locked.datasetId !== found.datasetId) {
        throw new Refused(409, {
          error: "dataset_changed",
          message: "Someone else just switched this chart’s dataset. Check it and try again.",
        });
      }
      // A transaction that already ended must not take a place in the delivery order.
      if (held.ended === true) throw new Refused(503, { error: "unavailable" });
      held.slot = delivery.reserve(scopeKey);

      const forced = await forceVersions(tx, { datasetId: found.datasetId, chartIds: [chartId] });
      await markChanged(tx, { chartId }, user.id);
      const plan = await planData(tx, chart, version);
      const datasetId = await restoreData(tx, version, chart.workspaceId, plan);
      const { revision } = await tx.chart.update({
        where: { id: chartId },
        data: { revision: { increment: 1 } },
        select: { revision: true },
      });
      await tx.chart.update({
        where: { id: chartId },
        data: {
          title: version.title,
          type: version.type,
          config: version.config as Prisma.InputJsonValue,
          datasetId,
          lastRestoreRevision: revision,
          sharedFiltersRevision: revision,
          comparisonRevision: revision,
        },
      });
      const notes = await reattachAnnotations(tx, chartId);
      const restored = await saveVersion(tx, chartId, "restore", {
        restored: { version: number, savedBy: user.id },
      });
      const [entry] = await toEntries(tx, [
        await tx.chartVersion.findUniqueOrThrow({
          where: { chartId_number: { chartId, number: restored.version } },
          select: ENTRY_SELECT,
        }),
      ]);
      if (entry === undefined) throw new Error("the restored version is missing");
      return { entry, created: [...forced, restored], notes };
    }, RESTORE_TRANSACTION_LIMITS);
  } catch (err) {
    // Rolled back: release the place in the delivery order without sending anything.
    held.ended = true;
    if (held.slot !== undefined) delivery.settle(scopeKey, held.slot, null);
    throw err;
  }
  const { slot } = held;
  if (slot !== undefined) {
    delivery.settle(scopeKey, slot, () => {
      sendVersionsCreated(io, done.created);
      io.to(chartRoom(chartId)).emit("chart:restored", {
        chartId,
        version: number,
        restoredBy: { id: user.id, name: user.displayName },
      });
      viewersChanged(io, [chartRoom(chartId)]);
      sendAnnotationsUpdated(io, done.notes);
    });
  }
  return done.entry;
}
