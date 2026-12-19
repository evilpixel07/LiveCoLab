import type { ApiSourceStatus, DatasetResource } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";
import type { BeforeDatasetReplace } from "../datasets/replaceHook.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot } from "../ops/ordered-delivery.js";
import { Refused } from "../refused.js";
import { chartRoom } from "../socket/chart-room.js";
import { failureBody, failureStatus, type FetchLimits, type ProviderFailure } from "./fetch.js";
import { loadProviderTable } from "./load.js";
import { latestDate, type ProviderRegistry, type ProviderTable } from "./providers.js";
import { columnsWithIds, insertTableRows } from "./rows.js";
import { fetchedResults, SOURCE_STATUS_SELECT, sourceStatus } from "./status.js";

/** Replacing up to 50,000 rows and writing their snapshot, as an import does. */
const REFRESH_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 120_000 } as const;

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const UNSUPPORTED: ProviderFailure = {
  code: "invalid_response",
  message: "This source’s settings are no longer supported. Create a new source instead.",
};

const storedColumnsSchema = z.array(z.object({ id: z.string(), name: z.string() }));

export interface RefreshDeps {
  app: FastifyInstance;
  db: Db;
  providers: ProviderRegistry;
  fetchLimits: FetchLimits;
  refreshIntervalMs: number;
  beforeDatasetReplace: BeforeDatasetReplace;
}

interface RefreshedDataset {
  id: string;
  revision: number;
  rowCount: number;
}

export type RefreshAnswer =
  | { status: 200; body: { dataset: RefreshedDataset; source: ApiSourceStatus } }
  | { status: 422 | 502; body: ReturnType<typeof failureBody> & { source: ApiSourceStatus } }
  | { status: 429; body: { error: "rate_limited"; message: string; retryAfterSeconds: number } }
  | { status: 403 | 404 | 503; body: unknown };

/**
 * Fetches an API dataset again with its stored parameters (ARCHITECTURE.md section 11.4,
 * AC-DATA-07-1, 07-2, 07-4). The attempt is claimed first in one statement, so a source is
 * fetched at most once per interval whatever instance or browser asks. The request skips the
 * shared cache, and its answer replaces the cached one.
 *
 * On success one transaction, under the dataset's row lock, calls `beforeDatasetReplace`, then
 * writes the new rows, revision, `refresh` snapshot, and source status; after commit every chart
 * on the dataset gets `dataset:updated`. Columns, and rows about the same date, keep their IDs.
 * On any failure, `no_rates` included, the data and revision stay as they are, the reason is
 * stored, and the charts get `dataset:refresh_failed`.
 */
export async function refreshApiSource(
  deps: RefreshDeps,
  { datasetId }: DatasetResource,
  mayRefresh: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<RefreshAnswer> {
  const { app, db, providers, fetchLimits, refreshIntervalMs } = deps;
  const attemptAt = new Date();
  const claimed = await db.apiSource.updateMany({
    where: {
      datasetId,
      OR: [
        { lastAttemptAt: null },
        { lastAttemptAt: { lte: new Date(attemptAt.getTime() - refreshIntervalMs) } },
      ],
    },
    data: { lastAttemptAt: attemptAt },
  });
  const source = await db.apiSource.findUnique({
    where: { datasetId },
    select: { provider: true, params: true, lastAttemptAt: true },
  });
  if (source === null) return { status: 404, body: NOT_FOUND };
  if (claimed.count === 0) {
    const since = attemptAt.getTime() - (source.lastAttemptAt?.getTime() ?? 0);
    const seconds = Math.max(1, Math.ceil((refreshIntervalMs - since) / 1000));
    return {
      status: 429,
      body: {
        error: "rate_limited",
        message: `This source was fetched moments ago. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
        retryAfterSeconds: seconds,
      },
    };
  }

  const provider = providers[source.provider];
  const params = provider?.parseParams(source.params);
  if (provider === undefined || params?.success !== true) {
    return fail(deps, datasetId, attemptAt, UNSUPPORTED);
  }
  const loaded = await loadProviderTable(db, provider, params.data, {
    useCache: false,
    limits: fetchLimits,
  });
  if (!loaded.ok) {
    app.log.info(
      { provider: provider.name, code: loaded.failure.code, status: loaded.failure.status },
      "api source: refresh failed",
    );
    return fail(deps, datasetId, attemptAt, loaded.failure);
  }
  return replaceData(deps, datasetId, loaded.table, loaded.fetchedAt, mayRefresh);
}

/** Records why the refresh failed and tells the charts; the data stays as it is. */
async function fail(
  { app, db }: RefreshDeps,
  datasetId: string,
  attemptAt: Date,
  failure: ProviderFailure,
): Promise<RefreshAnswer> {
  // Only while this is still the latest attempt: a newer one has its own outcome.
  const recorded = await db.apiSource.updateMany({
    where: { datasetId, lastAttemptAt: attemptAt },
    data: { lastError: failure.message },
  });
  const stored = await db.apiSource.findUnique({
    where: { datasetId },
    select: {
      ...SOURCE_STATUS_SELECT,
      dataset: { select: { charts: { select: { id: true } } } },
    },
  });
  if (stored === null) return { status: 404, body: NOT_FOUND };
  const source = sourceStatus(stored);
  const rooms = stored.dataset.charts.map((chart) => chartRoom(chart.id));
  if (recorded.count > 0 && rooms.length > 0) {
    app.io.to(rooms).emit("dataset:refresh_failed", {
      datasetId,
      error: failure.message,
      lastSuccessAt: source.lastSuccessAt,
    });
  }
  return { status: failureStatus(failure), body: { ...failureBody(failure), source } };
}

/** Replaces the dataset's data with `table` as a new revision, then tells the charts. */
async function replaceData(
  { app, db, beforeDatasetReplace }: RefreshDeps,
  datasetId: string,
  table: ProviderTable,
  fetchedAt: Date,
  mayRefresh: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<RefreshAnswer> {
  const scopeKey = `dataset:${datasetId}`;
  const held: { slot?: DeliverySlot; ended?: boolean } = {};
  let result: { dataset: RefreshedDataset; source: ApiSourceStatus; rooms: string[] };
  try {
    result = await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ columns: Prisma.JsonValue }[]>`
        SELECT columns FROM datasets WHERE id = ${datasetId}::uuid FOR UPDATE`;
      if (locked === undefined) throw new Refused(404, NOT_FOUND);
      if (!(await mayRefresh(tx))) throw new Refused(403, FORBIDDEN);
      if (held.ended === true) throw new Refused(503, { error: "unavailable" });
      held.slot = app.delivery.reserve(scopeKey);
      const charts = await tx.chart.findMany({ where: { datasetId }, select: { id: true } });
      // Before anything changes, so each chart's checkpoint records what it showed.
      await beforeDatasetReplace(tx, {
        datasetId,
        chartIds: charts.map((chart) => chart.id),
        reason: "refresh",
      });
      const columns = columnsWithIds(table.columns, storedColumnsSchema.parse(locked.columns));
      const previous = await tx.datasetRow.findMany({
        where: { datasetId },
        select: { rowId: true, data: true },
      });
      await tx.datasetRow.deleteMany({ where: { datasetId } });
      await insertTableRows(tx, datasetId, columns, table.rows, previous);
      const dataset = await tx.dataset.update({
        where: { id: datasetId },
        data: {
          columns: columns as unknown as Prisma.InputJsonValue,
          rowCount: table.rows.length,
          revision: { increment: 1 },
        },
        select: { id: true, revision: true, rowCount: true },
      });
      await writeDatasetSnapshot(tx, datasetId, "refresh");
      const source = await tx.apiSource.update({
        where: { datasetId },
        data: {
          lastSuccessAt: fetchedAt,
          lastError: null,
          ...fetchedResults(latestDate(table), table.missing),
        },
        select: SOURCE_STATUS_SELECT,
      });
      return {
        dataset,
        source: sourceStatus(source),
        rooms: charts.map((chart) => chartRoom(chart.id)),
      };
    }, REFRESH_TRANSACTION_LIMITS);
  } catch (err) {
    // Rolled back: release the place in the delivery order without sending anything.
    held.ended = true;
    if (held.slot !== undefined) app.delivery.settle(scopeKey, held.slot, null);
    if (err instanceof Refused) {
      return { status: err.status as 403 | 404 | 503, body: err.body };
    }
    throw err;
  }

  const { dataset, source, rooms } = result;
  if (held.slot !== undefined) {
    app.delivery.settle(scopeKey, held.slot, () => {
      if (rooms.length > 0) {
        app.io.to(rooms).emit("dataset:updated", {
          datasetId,
          datasetRevision: dataset.revision,
          reason: "refresh",
        });
      }
    });
  }
  return { status: 200, body: { dataset, source } };
}
