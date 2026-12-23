import { isDeepStrictEqual } from "node:util";
import type { VersionCreatedPayload, VersionKind, VersionSummary } from "@livecolab/shared";
import type { DatasetReplace } from "../datasets/replaceHook.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { DbClient } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";

// Chart versions (COL-03, ARCHITECTURE.md section 12, PRD D58). Every change to a chart, or to the
// dataset it shows, is counted on the chart in the change's own transaction; saving a version
// starts the count again. Locks are always taken in the order dataset, then chart.

/** A chart with the changes it has gathered since its last version. */
export interface ChangedChart {
  id: string;
  changes: number;
}

/**
 * Records one committed change on a chart, or on every chart bound to a dataset. Call it in the
 * change's transaction, holding the row lock of the chart or dataset, before changing anything
 * that hangs off the chart, such as its annotations.
 */
export async function markChanged(
  tx: Prisma.TransactionClient,
  changed: { chartId: string } | { datasetId: string },
  userId: string,
): Promise<ChangedChart[]> {
  const where =
    "chartId" in changed
      ? Prisma.sql`id = ${changed.chartId}::uuid`
      : Prisma.sql`dataset_id = ${changed.datasetId}::uuid`;
  return tx.$queryRaw<ChangedChart[]>`
    UPDATE charts
    SET ops_since_version = ops_since_version + 1, last_op_at = now(),
      version_author_ids = CASE WHEN ${userId}::uuid = ANY(version_author_ids)
        THEN version_author_ids ELSE array_append(version_author_ids, ${userId}::uuid) END
    WHERE ${where}
    RETURNING id, ops_since_version AS changes`;
}

/** Keeps the dataset as it is until the transaction ends. Take it before any chart's lock. */
export async function lockDataset(tx: Prisma.TransactionClient, datasetId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM datasets WHERE id = ${datasetId}::uuid FOR SHARE`;
}

export interface VersionState {
  datasetId: string;
  versionSeq: number;
  changes: number;
  /** Time since the last change, by the database's clock, which stamped it; null when none. */
  idleMs: number | null;
}

/** Locks the chart against changes and other checkpoints; null when it is gone. */
export async function lockChart(
  tx: Prisma.TransactionClient,
  chartId: string,
): Promise<VersionState | null> {
  const [chart] = await tx.$queryRaw<VersionState[]>`
    SELECT dataset_id AS "datasetId", version_seq AS "versionSeq",
      ops_since_version AS changes,
      (EXTRACT(EPOCH FROM now() - last_op_at) * 1000)::float8 AS "idleMs"
    FROM charts WHERE id = ${chartId}::uuid FOR NO KEY UPDATE`;
  return chart ?? null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The paths at which two configs differ; an unset setting equals null. */
export function changedSettings(before: unknown, after: unknown, path = ""): string[] {
  // A comparison is one setting, saved as a whole.
  if (path !== "comparison" && (isObject(before) || isObject(after))) {
    const old = isObject(before) ? before : {};
    const now = isObject(after) ? after : {};
    return [...new Set([...Object.keys(old), ...Object.keys(now)])]
      .sort()
      .flatMap((key) => changedSettings(old[key], now[key], path === "" ? key : `${path}.${key}`));
  }
  return isDeepStrictEqual(before ?? null, after ?? null) ? [] : [path];
}

type Content = Pick<
  Prisma.ChartVersionGetPayload<object>,
  "title" | "type" | "config" | "datasetId" | "datasetRevision" | "pipeline"
>;

async function summarize(
  tx: Prisma.TransactionClient,
  before: Content,
  after: Content,
): Promise<VersionSummary> {
  const settings = [
    ...(before.title === after.title ? [] : ["title"]),
    ...(before.type === after.type ? [] : ["type"]),
    ...changedSettings(before.config, after.config),
  ];
  const summary: VersionSummary = {
    start: null,
    settings,
    data: null,
    steps: false,
    cellsChanged: 0,
    rowsAdded: 0,
    rowsRemoved: 0,
  };
  const { datasetId } = after;
  if (before.datasetId !== datasetId) return { ...summary, data: "switch" };
  if (before.datasetRevision === after.datasetRevision) return summary;
  const revision = { gt: before.datasetRevision, lte: after.datasetRevision };
  const replaced = await tx.datasetSnapshot.findFirst({
    where: { datasetId, revision, reason: { in: ["import", "refresh"] } },
    orderBy: { revision: "desc" },
    select: { reason: true },
  });
  const [counts] = await tx.$queryRaw<{ cells: number; added: number; removed: number }[]>`
    SELECT
      (count(DISTINCT (target->>'rowId', target->>'columnId'))
        FILTER (WHERE kind = 'setCell'))::int AS cells,
      (count(*) FILTER (WHERE kind = 'insertRow'))::int AS added,
      (count(*) FILTER (WHERE kind = 'deleteRow'))::int AS removed
    FROM operations
    WHERE scope = 'dataset' AND scope_id = ${datasetId}::uuid
      AND revision > ${before.datasetRevision} AND revision <= ${after.datasetRevision}`;
  return {
    ...summary,
    data: (replaced?.reason ?? null) as "import" | "refresh" | null,
    steps: !isDeepStrictEqual(before.pipeline, after.pipeline),
    cellsChanged: counts?.cells ?? 0,
    rowsAdded: counts?.added ?? 0,
    rowsRemoved: counts?.removed ?? 0,
  };
}

/**
 * Saves the chart as it is now as its next version, with a snapshot of its dataset, and starts
 * counting its changes again. The caller holds the dataset's lock and then the chart's, and sends
 * the returned `chart:version_created` to the chart's room after commit.
 */
export async function saveVersion(
  tx: Prisma.TransactionClient,
  chartId: string,
  kind: VersionKind,
  {
    start = "existing",
    named = null,
    restored = null,
  }: {
    /** What the chart's first version records. */
    start?: "created" | "existing";
    named?: { label: string; savedBy: string } | null;
    restored?: { version: number; savedBy: string } | null;
  } = {},
): Promise<VersionCreatedPayload> {
  const chart = await tx.chart.findUniqueOrThrow({
    where: { id: chartId },
    select: {
      title: true,
      type: true,
      config: true,
      revision: true,
      datasetId: true,
      versionSeq: true,
      versionAuthorIds: true,
      dataset: { select: { pipeline: true } },
    },
  });
  const { revision: datasetRevision } = await writeDatasetSnapshot(
    tx,
    chart.datasetId,
    "checkpoint",
  );
  const content = {
    title: chart.title,
    type: chart.type,
    config: chart.config,
    datasetId: chart.datasetId,
    datasetRevision,
    pipeline: chart.dataset.pipeline,
  };
  const previous = await tx.chartVersion.findUnique({
    where: { chartId_number: { chartId, number: chart.versionSeq } },
  });
  const summary: VersionSummary =
    previous === null
      ? {
          start,
          settings: [],
          data: null,
          steps: false,
          cellsChanged: 0,
          rowsAdded: 0,
          rowsRemoved: 0,
        }
      : await summarize(tx, previous, content);
  // Which data came back, whichever dataset now holds it.
  if (
    restored !== null &&
    (previous?.datasetId !== content.datasetId || previous.datasetRevision !== datasetRevision)
  ) {
    summary.data = "restore";
  }
  const number = chart.versionSeq + 1;
  await tx.chartVersion.create({
    data: {
      ...content,
      config: content.config as Prisma.InputJsonValue,
      pipeline: content.pipeline as Prisma.InputJsonValue,
      chartId,
      number,
      kind,
      label: named?.label ?? null,
      savedBy: (named ?? restored)?.savedBy ?? null,
      restoredFromVersion: restored?.version ?? null,
      chartRevision: chart.revision,
      authorIds: chart.versionAuthorIds,
      summary: summary as unknown as Prisma.InputJsonObject,
    },
  });
  // Not through the client, which would set `updated_at`: saving a version changes nothing.
  await tx.$executeRaw`
    UPDATE charts SET version_seq = ${number}, ops_since_version = 0, last_op_at = NULL,
      version_author_ids = '{}'
    WHERE id = ${chartId}::uuid`;
  return { chartId, version: number, kind, label: named?.label ?? null };
}

/**
 * The forced checkpoint (`BeforeDatasetReplace`): saves each chart as it is before its data is
 * replaced, it moves to another dataset, or an older version is restored, unless nothing changed
 * since its last version.
 */
export async function forceVersions(
  tx: Prisma.TransactionClient,
  { datasetId, chartIds }: Pick<DatasetReplace, "datasetId" | "chartIds">,
): Promise<VersionCreatedPayload[]> {
  const created: VersionCreatedPayload[] = [];
  for (const chartId of [...chartIds].sort()) {
    const chart = await lockChart(tx, chartId);
    if (chart?.datasetId !== datasetId) continue;
    if (chart.versionSeq > 0 && chart.changes === 0) continue;
    created.push(await saveVersion(tx, chartId, "forced"));
  }
  return created;
}

/**
 * Whether a restore moved the chart away from this dataset: an edit still aimed at it was made
 * before the restore. The version before a restore always has the dataset the chart used then.
 */
export async function leftByRestore(
  db: DbClient,
  chartId: string,
  datasetId: string,
): Promise<boolean> {
  const found = await db.$queryRaw<unknown[]>`
    SELECT 1 FROM chart_versions AS after
    JOIN chart_versions AS before
      ON before.chart_id = after.chart_id AND before.number = after.number - 1
    WHERE after.chart_id = ${chartId}::uuid AND after.kind = 'restore'
      AND before.dataset_id = ${datasetId}::uuid AND after.dataset_id <> before.dataset_id
    LIMIT 1`;
  return found.length > 0;
}
