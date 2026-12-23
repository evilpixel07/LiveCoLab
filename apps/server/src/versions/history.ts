import {
  VERSION_PAGE,
  datasetColumnSchema,
  type ChartResource,
  type VersionCreatedPayload,
  type VersionEntry,
  type VersionPreview,
  type VersionSummary,
} from "@livecolab/shared";
import { z } from "zod";
import { loadChartResource } from "../charts/access.js";
import { readComparisonOf } from "../charts/comparison.js";
import type { Db, DbClient } from "../db.js";
import { transformedOutput, type OutputCache } from "../datasets/output.js";
import { readDatasetSnapshot } from "../datasets/snapshots.js";
import { Prisma } from "../generated/prisma/client.js";
import { authorize } from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { lockChart, lockDataset, saveVersion } from "./model.js";

// The version history of a chart as its viewers read it, and named versions (COL-03, PRD D59).

const storedColumnsSchema = z.array(datasetColumnSchema);

export const ENTRY_SELECT = {
  number: true,
  kind: true,
  label: true,
  createdAt: true,
  savedBy: true,
  authorIds: true,
  summary: true,
  restoredFromVersion: true,
} as const;

type StoredEntry = Prisma.ChartVersionGetPayload<{ select: typeof ENTRY_SELECT }>;

export async function toEntries(
  db: DbClient,
  stored: readonly StoredEntry[],
): Promise<VersionEntry[]> {
  const ids = new Set(
    stored.flatMap(({ authorIds, savedBy }) =>
      savedBy === null ? authorIds : [...authorIds, savedBy],
    ),
  );
  const users = await db.user.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, displayName: true },
  });
  const names = new Map(users.map((user) => [user.id, user.displayName]));
  const person = (id: string) => ({ id, name: names.get(id) ?? null });
  return stored.map(({ authorIds, savedBy, createdAt, summary, ...entry }) => ({
    ...entry,
    createdAt: createdAt.toISOString(),
    savedBy: savedBy === null ? null : person(savedBy),
    authors: authorIds.map(person),
    // Written by `saveVersion` only.
    summary: summary as unknown as VersionSummary,
  }));
}

/** A page of the chart's versions, newest first, older than `before` when given. */
export async function listVersions(
  db: DbClient,
  chartId: string,
  before?: number,
): Promise<VersionEntry[]> {
  const stored = await db.chartVersion.findMany({
    where: { chartId, ...(before === undefined ? {} : { number: { lt: before } }) },
    orderBy: { number: "desc" },
    take: VERSION_PAGE,
    select: ENTRY_SELECT,
  });
  return toEntries(db, stored);
}

/**
 * The chart as version `number` saved it, with its exact data after the steps it had then; null
 * when there is no such version. Like a chart snapshot, it has rows or the steps' output, not
 * both. The comparison is read with the caller's own access, as for the chart itself.
 */
export async function readVersion(
  db: Db,
  outputCache: OutputCache,
  chart: ChartResource,
  number: number,
  userId: string,
): Promise<VersionPreview | null> {
  return db.$transaction(
    async (tx) => {
      const version = await tx.chartVersion.findUnique({
        where: { chartId_number: { chartId: chart.chartId, number } },
        select: {
          ...ENTRY_SELECT,
          title: true,
          type: true,
          config: true,
          datasetId: true,
          datasetRevision: true,
          pipeline: true,
        },
      });
      if (version === null) return null;
      const { title, type, config, datasetId, datasetRevision, pipeline, ...entry } = version;
      const [entries, dataset, snapshot] = [
        await toEntries(tx, [entry]),
        await tx.dataset.findUniqueOrThrow({ where: { id: datasetId }, select: { name: true } }),
        await readDatasetSnapshot(tx, datasetId, datasetRevision),
      ];
      const listed = entries[0];
      // The database keeps a version's snapshot for as long as the version.
      if (snapshot === null || listed === undefined) throw new Error("version without its data");
      const columns = storedColumnsSchema.parse(snapshot.columns);
      const rows = snapshot.rows.map(({ id, data }) => ({
        id,
        data: data as Record<string, string | number | boolean | null>,
      }));
      const output = await transformedOutput(
        outputCache,
        { id: datasetId, revision: datasetRevision, pipeline, columns },
        () => Promise.resolve(rows),
      );
      return {
        version: listed,
        chart: { title, type, dataset: { id: datasetId, name: dataset.name } },
        config: config as Record<string, unknown>,
        columns,
        rows: output === null ? rows : null,
        pipeline: pipeline as Record<string, unknown>[],
        output,
        comparison: await readComparisonOf(tx, outputCache, chart.workspaceId, config, userId),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** As long as an automatic version may take: it may snapshot a dataset of the largest size. */
const SAVE_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 60_000 } as const;

/**
 * Saves the chart as it is now as a `named` version, also when nothing changed since the last one
 * (PRD D59). `version.saveNamed` is checked again under the chart's lock, which is the check that
 * counts. The caller sends `created` to the chart's room.
 */
export async function saveNamedVersion(
  db: Db,
  chartId: string,
  userId: string,
  label: string,
): Promise<{ entry: VersionEntry; created: VersionCreatedPayload }> {
  return db.$transaction(async (tx) => {
    const found = await tx.chart.findUnique({
      where: { id: chartId },
      select: { datasetId: true },
    });
    if (found === null) throw new Refused(404, { error: "not_found" });
    await lockDataset(tx, found.datasetId);
    const locked = await lockChart(tx, chartId);
    const chart = locked === null ? null : await loadChartResource(tx, chartId, userId);
    if (locked === null || chart === null) throw new Refused(404, { error: "not_found" });
    const access = await authorize(tx, userId, "version.saveNamed", chart);
    if (!access.ok) {
      throw access.reason === "forbidden"
        ? new Refused(403, { error: "forbidden" })
        : new Refused(404, { error: "not_found" });
    }
    if (locked.datasetId !== found.datasetId) {
      throw new Refused(409, {
        error: "dataset_changed",
        message: "Someone else just switched this chart’s dataset. Check it and try again.",
      });
    }
    const created = await saveVersion(tx, chartId, "named", { named: { label, savedBy: userId } });
    const [entry] = await toEntries(tx, [
      await tx.chartVersion.findUniqueOrThrow({
        where: { chartId_number: { chartId, number: created.version } },
        select: ENTRY_SELECT,
      }),
    ]);
    if (entry === undefined) throw new Error("the saved version is missing");
    return { entry, created };
  }, SAVE_TRANSACTION_LIMITS);
}
