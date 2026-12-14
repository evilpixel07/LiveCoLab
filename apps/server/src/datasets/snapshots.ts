import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { z } from "zod";
import type { Db } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DatasetSnapshotReason } from "../generated/prisma/enums.js";

const compress = promisify(gzip);
const decompress = promisify(gunzip);

/** A row as a snapshot keeps it: its stable ID, its sort position, and its cells by column ID. */
export interface SnapshotRow {
  id: string;
  position: string;
  data: Record<string, unknown>;
}

export interface DatasetSnapshotContent {
  datasetId: string;
  revision: number;
  columns: Prisma.JsonValue;
  rows: SnapshotRow[];
  reason: DatasetSnapshotReason;
  createdAt: Date;
}

const snapshotRowsSchema = z.array(
  z.strictObject({
    id: z.string(),
    position: z.string(),
    data: z.record(z.string(), z.unknown()),
  }),
);

/**
 * Writes a snapshot of the dataset's current columns and rows at its current revision, unless one
 * exists for that revision already (ARCHITECTURE.md section 8: at import, refresh, restore, and a
 * checkpoint with no snapshot yet). Rows are stored as gzip-compressed JSON. Call it inside the
 * transaction that made the change, after it, so the snapshot matches the committed revision.
 * Returns the revision and whether a new snapshot was written.
 */
export async function writeDatasetSnapshot(
  tx: Prisma.TransactionClient,
  datasetId: string,
  reason: DatasetSnapshotReason,
): Promise<{ revision: number; written: boolean }> {
  const dataset = await tx.dataset.findUniqueOrThrow({
    where: { id: datasetId },
    select: { revision: true, columns: true },
  });
  const existing = await tx.datasetSnapshot.findUnique({
    where: { datasetId_revision: { datasetId, revision: dataset.revision } },
    select: { revision: true },
  });
  if (existing !== null) return { revision: dataset.revision, written: false };
  const rows = await tx.datasetRow.findMany({
    where: { datasetId },
    orderBy: [{ position: "asc" }, { rowId: "asc" }],
    select: { rowId: true, position: true, data: true },
  });
  const content: SnapshotRow[] = rows.map((row) => ({
    id: row.rowId,
    position: row.position,
    data: row.data as Record<string, unknown>,
  }));
  const packed = await compress(Buffer.from(JSON.stringify(content), "utf8"));
  const inserted = await tx.datasetSnapshot.createMany({
    data: [
      {
        datasetId,
        revision: dataset.revision,
        columns: dataset.columns as Prisma.InputJsonValue,
        rows: new Uint8Array(packed),
        rowCount: content.length,
        reason,
      },
    ],
    skipDuplicates: true,
  });
  return { revision: dataset.revision, written: inserted.count === 1 };
}

/** Reads the snapshot of `datasetId` at `revision`, or null when there is none. */
export async function readDatasetSnapshot(
  db: Db | Prisma.TransactionClient,
  datasetId: string,
  revision: number,
): Promise<DatasetSnapshotContent | null> {
  const snapshot = await db.datasetSnapshot.findUnique({
    where: { datasetId_revision: { datasetId, revision } },
  });
  if (snapshot === null) return null;
  const json: unknown = JSON.parse((await decompress(snapshot.rows)).toString("utf8"));
  return {
    datasetId: snapshot.datasetId,
    revision: snapshot.revision,
    columns: snapshot.columns,
    rows: snapshotRowsSchema.parse(json),
    reason: snapshot.reason,
    createdAt: snapshot.createdAt,
  };
}
