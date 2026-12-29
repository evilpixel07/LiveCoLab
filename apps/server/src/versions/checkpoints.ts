import type { VersionCreatedPayload } from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { chartRoom } from "../socket/chart-room.js";
import type { RealtimeServer } from "../socket/server.js";
import {
  lockChart,
  lockDataset,
  saveVersion,
  type ChangedChart,
  type VersionState,
} from "./model.js";

/** When a chart gets an automatic version (`CHECKPOINT_IDLE_MS`, `CHECKPOINT_MAX_OPS`). */
export interface CheckpointThresholds {
  /** This long after its last change. */
  idleMs: number;
  /** As soon as it has this many changes since its last version. */
  maxOps: number;
}

export const DEFAULT_CHECKPOINTS: CheckpointThresholds = { idleMs: 60_000, maxOps: 50 };

/** How often charts that went idle are looked for (PROPOSAL, ARCHITECTURE.md section 12). */
export const CHECKPOINT_SCAN_MS = 10_000;

/** Most charts one scan takes; the rest wait for the next. */
const SCAN_BATCH = 100;

/** A version may have to snapshot a dataset of the largest size. */
const CHECKPOINT_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 60_000 } as const;

export interface Checkpoints {
  /** Saves a version soon of each chart that has reached the change limit. Never throws. */
  changed(charts: readonly ChangedChart[]): void;
  /**
   * Saves the first version of a chart, or of every chart on a dataset, that has none: charts
   * made before version history. Call it before a change, outside its transaction.
   */
  ensureStarted(target: { chartId: string } | { datasetId: string }): Promise<void>;
  /** Resolves when no scan runs and every version it asked for is saved or has failed. */
  settled(): Promise<void>;
  /** Stops the timer and waits for the version being saved. Unsaved ones are found after a restart. */
  close(): Promise<void>;
}

/** Tells a chart's viewers about versions saved for it. Call after commit. */
export function sendVersionsCreated(
  io: RealtimeServer,
  versions: readonly VersionCreatedPayload[],
): void {
  for (const version of versions) {
    io.to(chartRoom(version.chartId)).emit("chart:version_created", version);
  }
}

/**
 * Automatic versions (AC-COL-03-1). What is due is read from `charts`, never from memory, so a
 * restart loses nothing, and it is checked again under the chart's lock, so two instances, or a
 * scan and an edit, save one version. Versions are saved one at a time, apart from the edits
 * that made them due, so a large snapshot never delays the edit's answer.
 */
export function createCheckpoints({
  db,
  io,
  log,
  thresholds: { idleMs, maxOps },
}: {
  db: Db;
  io: RealtimeServer;
  log: FastifyBaseLogger;
  thresholds: CheckpointThresholds;
}): Checkpoints {
  const queue = new Set<string>();
  const started = new Set<string>();
  let worker: Promise<void> | null = null;
  let scanning: Promise<void> | null = null;
  let closed = false;

  /** Saves a version if `due` says so once the chart is locked. */
  async function checkpoint(chartId: string, due: (chart: VersionState) => boolean): Promise<void> {
    const version = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      // Another instance is saving this chart; if it stays due, the next scan finds it again.
      const [job] = await tx.$queryRaw<{ mine: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`checkpoint:${chartId}`}, 0)) AS mine`;
      if (job?.mine !== true) return null;
      const found = await tx.chart.findUnique({
        where: { id: chartId },
        select: { datasetId: true },
      });
      if (found === null) return null;
      await lockDataset(tx, found.datasetId);
      const chart = await lockChart(tx, chartId);
      // It moved to another dataset meanwhile; that is a change, so it is due again later.
      if (chart?.datasetId !== found.datasetId || !due(chart)) return null;
      return saveVersion(tx, chartId, "auto");
    }, CHECKPOINT_TRANSACTION_LIMITS);
    if (version !== null) sendVersionsCreated(io, [version]);
  }

  const isDue = (chart: VersionState) =>
    chart.changes >= maxOps ||
    (chart.changes > 0 && chart.idleMs !== null && chart.idleMs >= idleMs);

  async function work(): Promise<void> {
    for (const chartId of queue) {
      if (closed) break;
      queue.delete(chartId);
      try {
        await checkpoint(chartId, isDue);
      } catch (err) {
        // Still due, so the next scan tries again.
        log.error({ err, chartId }, "version checkpoint failed");
      }
    }
    worker = null;
  }

  function enqueue(chartIds: readonly string[]): void {
    if (closed) return;
    for (const chartId of chartIds) queue.add(chartId);
    if (queue.size > 0) worker ??= work();
  }

  async function scan(): Promise<void> {
    // The database's clock stamps every change, so it also says how long ago that was.
    const due = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM charts
      WHERE last_op_at IS NOT NULL
        AND (last_op_at <= now() - make_interval(secs => ${idleMs / 1000}::float8)
          OR ops_since_version >= ${maxOps})
      ORDER BY last_op_at
      LIMIT ${SCAN_BATCH}`;
    enqueue(due.map((chart) => chart.id));
  }

  const timer = setInterval(() => {
    scanning ??= scan()
      .catch((err: unknown) => log.error({ err }, "version checkpoint scan failed"))
      .finally(() => {
        scanning = null;
      });
  }, CHECKPOINT_SCAN_MS);
  timer.unref();

  async function settled(): Promise<void> {
    await scanning;
    await worker;
  }

  return {
    settled,
    changed(charts) {
      enqueue(charts.filter((chart) => chart.changes >= maxOps).map((chart) => chart.id));
    },
    async ensureStarted(target) {
      // New charts start with a version, so once seen, a chart or dataset needs no other look.
      const key = "chartId" in target ? target.chartId : target.datasetId;
      if (started.has(key)) return;
      const charts = await db.chart.findMany({
        where: {
          versionSeq: 0,
          ...("chartId" in target ? { id: target.chartId } : { datasetId: target.datasetId }),
        },
        select: { id: true },
      });
      for (const { id } of charts) await checkpoint(id, (chart) => chart.versionSeq === 0);
      started.add(key);
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await settled();
    },
  };
}
