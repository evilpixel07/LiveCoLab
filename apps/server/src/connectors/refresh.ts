import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  API_REFRESH_CLAIM_MS,
  type AnnotationSummary,
  type ApiSourceStatus,
  type DatasetResource,
  type VersionCreatedPayload,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { orphanAnnotations, sendAnnotationsUpdated } from "../annotations/model.js";
import { comparisonRooms, sendComparisonUpdated } from "../charts/comparison.js";
import type { Db } from "../db.js";
import type { BeforeDatasetReplace } from "../datasets/replaceHook.js";
import { sendVersionsCreated } from "../versions/checkpoints.js";
import { markChanged } from "../versions/model.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot } from "../ops/ordered-delivery.js";
import { Refused } from "../refused.js";
import { chartRoom } from "../socket/chart-room.js";
import { failureBody, failureStatus, type FetchLimits, type ProviderFailure } from "./fetch.js";
import { loadProviderTable } from "./load.js";
import { latestDate, type ProviderRegistry, type ProviderTable } from "./providers.js";
import { columnsWithIds, insertRows, rowsWithIds, sameRows, type StoredRow } from "./rows.js";
import { viewersChanged } from "../share/live.js";
import { fetchedResults, SOURCE_STATUS_SELECT, sourceStatus } from "./status.js";

/** Replacing up to 50,000 rows and writing their snapshot, as an import does. */
const REFRESH_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 120_000 } as const;

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const IN_PROGRESS = {
  error: "refresh_in_progress",
  message: "This source is still being refreshed. The result will show here when it is done.",
} as const;
const SUPERSEDED = {
  error: "refresh_superseded",
  message: "A newer refresh of this source took over, so this one was not used.",
} as const;
const UNSUPPORTED: ProviderFailure = {
  code: "invalid_response",
  message: "This source’s settings are no longer supported. Create a new source instead.",
};

const CLAIM_ENDED = { refreshId: null, refreshExpiresAt: null } as const;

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
  | {
      status: 200;
      body: { changed: boolean; dataset: RefreshedDataset; source: ApiSourceStatus };
    }
  | { status: 422 | 502; body: ReturnType<typeof failureBody> & { source: ApiSourceStatus } }
  | { status: 429; body: { error: "rate_limited"; message: string; retryAfterSeconds: number } }
  | { status: 403 | 404 | 409 | 503; body: unknown };

/**
 * Fetches an API dataset again with its stored parameters (ARCHITECTURE.md section 11.4,
 * AC-DATA-07-1, 07-2, 07-4). The refresh is claimed first in one statement, so whatever instance
 * or browser asks, a source is fetched at most once per interval and never twice at a time. The
 * claim also decides who may store a result: if it lapsed and another refresh took over, this
 * one's answer is dropped. The request skips the shared cache, and its answer replaces the
 * cached one.
 *
 * On success one transaction, under the dataset's row lock, compares the answer with the stored
 * data. New data calls `beforeDatasetReplace`, then writes the rows, revision, and `refresh`
 * snapshot, and after commit every chart on the dataset gets `dataset:updated`; columns, and rows
 * about the same date, keep their IDs. The same data changes only the source status, sent as
 * `dataset:checked`. On any failure, `no_rates` included, the data and revision stay as they are,
 * the reason is stored, and the charts get `dataset:refresh_failed`.
 */
export async function refreshApiSource(
  deps: RefreshDeps,
  { datasetId }: DatasetResource,
  userId: string,
  mayRefresh: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<RefreshAnswer> {
  const { db, refreshIntervalMs } = deps;
  const refreshId = randomUUID();
  const interval = refreshIntervalMs / 1000;
  // Times are the database's, so instances with different clocks agree on them.
  const claimed = await db.$executeRaw`
    UPDATE api_sources
    SET last_attempt_at = now(), refresh_id = ${refreshId}::uuid,
        refresh_expires_at = now() + make_interval(secs => ${API_REFRESH_CLAIM_MS / 1000}::float8)
    WHERE dataset_id = ${datasetId}::uuid
      AND (last_attempt_at IS NULL
           OR last_attempt_at <= now() - make_interval(secs => ${interval}::float8))
      AND (refresh_id IS NULL OR refresh_expires_at <= now())`;
  if (claimed === 0) return refused(db, datasetId, interval);
  try {
    return await runRefresh(deps, datasetId, refreshId, userId, mayRefresh);
  } finally {
    // Already ended by a stored result; this covers a refusal or an unexpected error.
    await db.apiSource.updateMany({ where: { datasetId, refreshId }, data: CLAIM_ENDED });
  }
}

/** Why a refresh could not be claimed: too soon, or another one is still running. */
async function refused(db: Db, datasetId: string, interval: number): Promise<RefreshAnswer> {
  const [source] = await db.$queryRaw<{ wait: number }[]>`
    SELECT COALESCE(${interval}::float8 - EXTRACT(EPOCH FROM now() - last_attempt_at), 0)::float8
      AS wait
    FROM api_sources WHERE dataset_id = ${datasetId}::uuid`;
  if (source === undefined) return { status: 404, body: NOT_FOUND };
  if (source.wait <= 0) return { status: 409, body: IN_PROGRESS };
  const seconds = Math.max(1, Math.ceil(source.wait));
  return {
    status: 429,
    body: {
      error: "rate_limited",
      message: `This source was fetched moments ago. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
      retryAfterSeconds: seconds,
    },
  };
}

/** Fetches and stores the result for the refresh that holds the claim `refreshId`. */
async function runRefresh(
  deps: RefreshDeps,
  datasetId: string,
  refreshId: string,
  userId: string,
  mayRefresh: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<RefreshAnswer> {
  const { app, db, providers, fetchLimits } = deps;
  const source = await db.apiSource.findUnique({
    where: { datasetId },
    select: { provider: true, params: true },
  });
  if (source === null) return { status: 404, body: NOT_FOUND };
  const provider = providers[source.provider];
  const params = provider?.parseParams(source.params);
  if (provider === undefined || params?.success !== true) {
    return fail(deps, datasetId, refreshId, UNSUPPORTED);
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
    return fail(deps, datasetId, refreshId, loaded.failure);
  }
  return store(deps, datasetId, refreshId, loaded.table, loaded.fetchedAt, userId, mayRefresh);
}

/** Records why the refresh failed and tells the charts; the data stays as it is. */
async function fail(
  { app, db }: RefreshDeps,
  datasetId: string,
  refreshId: string,
  failure: ProviderFailure,
): Promise<RefreshAnswer> {
  const recorded = await db.apiSource.updateMany({
    where: { datasetId, refreshId },
    data: { lastError: failure.message, ...CLAIM_ENDED },
  });
  const stored = await db.apiSource.findUnique({
    where: { datasetId },
    select: {
      ...SOURCE_STATUS_SELECT,
      dataset: { select: { charts: { select: { id: true } } } },
    },
  });
  if (stored === null) return { status: 404, body: NOT_FOUND };
  // Another refresh took over: its outcome counts, not this failure.
  if (recorded.count === 0) return { status: 409, body: SUPERSEDED };
  const source = sourceStatus(stored);
  const rooms = stored.dataset.charts.map((chart) => chartRoom(chart.id));
  if (rooms.length > 0) {
    app.io.to(rooms).emit("dataset:refresh_failed", {
      datasetId,
      error: failure.message,
      lastSuccessAt: source.lastSuccessAt,
    });
  }
  return { status: failureStatus(failure), body: { ...failureBody(failure), source } };
}

/** Stores a successful answer: a new revision if the data changed, and the status either way. */
async function store(
  { app, db, beforeDatasetReplace }: RefreshDeps,
  datasetId: string,
  refreshId: string,
  table: ProviderTable,
  fetchedAt: Date,
  userId: string,
  mayRefresh: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<RefreshAnswer> {
  const scopeKey = `dataset:${datasetId}`;
  const held: { slot?: DeliverySlot; ended?: boolean } = {};
  let result: {
    changed: boolean;
    dataset: RefreshedDataset;
    source: ApiSourceStatus;
    rooms: string[];
    comparing: string[];
    orphaned: AnnotationSummary[];
    versions: VersionCreatedPayload[];
  };
  try {
    result = await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ columns: Prisma.JsonValue }[]>`
        SELECT columns FROM datasets WHERE id = ${datasetId}::uuid FOR UPDATE`;
      if (locked === undefined) throw new Refused(404, NOT_FOUND);
      if (!(await mayRefresh(tx))) throw new Refused(403, FORBIDDEN);
      if (held.ended === true) throw new Refused(503, { error: "unavailable" });
      held.slot = app.delivery.reserve(scopeKey);
      const charts = await tx.chart.findMany({ where: { datasetId }, select: { id: true } });
      const columns = columnsWithIds(table.columns, storedColumnsSchema.parse(locked.columns));
      const previous = (await tx.datasetRow.findMany({
        where: { datasetId },
        orderBy: { position: "asc" },
        select: { rowId: true, data: true },
      })) as StoredRow[];
      const rows = rowsWithIds(columns, table.rows, previous);
      const changed =
        !isDeepStrictEqual(columns, locked.columns) || !sameRows(columns, previous, rows);
      let versions: VersionCreatedPayload[] = [];
      if (changed) {
        // Before anything changes, so each chart's checkpoint records what it showed.
        versions = await beforeDatasetReplace(tx, {
          datasetId,
          chartIds: charts.map((chart) => chart.id),
          reason: "refresh",
        });
        await markChanged(tx, { datasetId }, userId);
        await tx.datasetRow.deleteMany({ where: { datasetId } });
        await insertRows(tx, datasetId, rows);
        await tx.dataset.update({
          where: { id: datasetId },
          data: {
            columns: columns as unknown as Prisma.InputJsonValue,
            rowCount: rows.length,
            revision: { increment: 1 },
          },
        });
        await writeDatasetSnapshot(tx, datasetId, "refresh");
      }
      // Last, so that a request made meanwhile is refused at once instead of waiting for this
      // row. It changes nothing if another refresh took over; then everything is rolled back.
      const stored = await tx.apiSource.updateMany({
        where: { datasetId, refreshId },
        data: {
          lastSuccessAt: fetchedAt,
          lastError: null,
          ...fetchedResults(latestDate(table), table.missing),
          ...CLAIM_ENDED,
        },
      });
      if (stored.count === 0) throw new Refused(409, SUPERSEDED);
      const { apiSource, ...dataset } = await tx.dataset.findUniqueOrThrow({
        where: { id: datasetId },
        select: {
          id: true,
          revision: true,
          rowCount: true,
          apiSource: { select: SOURCE_STATUS_SELECT },
        },
      });
      if (apiSource === null) throw new Refused(404, NOT_FOUND);
      return {
        changed,
        dataset,
        source: sourceStatus(apiSource),
        rooms: charts.map((chart) => chartRoom(chart.id)),
        comparing: changed ? await comparisonRooms(tx, datasetId) : [],
        // Rows keep their IDs by date; annotations on dates no longer served lose their target.
        orphaned: changed ? await orphanAnnotations(tx, { kind: "dataset", datasetId }) : [],
        versions,
      };
    }, REFRESH_TRANSACTION_LIMITS);
  } catch (err) {
    // Rolled back: release the place in the delivery order without sending anything.
    held.ended = true;
    if (held.slot !== undefined) app.delivery.settle(scopeKey, held.slot, null);
    if (err instanceof Refused) {
      return { status: err.status as 403 | 404 | 409 | 503, body: err.body };
    }
    throw err;
  }

  const { changed, dataset, source, rooms, comparing, orphaned, versions } = result;
  if (held.slot !== undefined) {
    app.delivery.settle(scopeKey, held.slot, () => {
      sendVersionsCreated(app.io, versions);
      sendComparisonUpdated(app.io, comparing, { datasetId, datasetRevision: dataset.revision });
      sendAnnotationsUpdated(app.io, orphaned);
      if (rooms.length === 0) return;
      if (changed) {
        app.io.to(rooms).emit("dataset:updated", {
          datasetId,
          datasetRevision: dataset.revision,
          reason: "refresh",
        });
        viewersChanged(app.io, rooms);
      } else {
        app.io.to(rooms).emit("dataset:checked", { datasetId, source });
      }
    });
  }
  return { status: 200, body: { changed, dataset, source } };
}
