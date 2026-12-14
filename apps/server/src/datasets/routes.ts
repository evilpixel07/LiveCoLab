import type { DatasetResource } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { permissionGuard, type ResourceLoader } from "../permissions/guard.js";

export interface DatasetRoutesOptions {
  db: Db;
}

const datasetParamsSchema = z.strictObject({ id: z.uuid() });

/** Loads the dataset named by the `:id` route parameter, with its stored workspace. */
function datasetLoader(db: Db): ResourceLoader<DatasetResource> {
  return async (request) => {
    const params = datasetParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const dataset = await db.dataset.findUnique({
      where: { id: params.data.id },
      select: { id: true, workspaceId: true },
    });
    return dataset === null
      ? null
      : { kind: "dataset", workspaceId: dataset.workspaceId, datasetId: dataset.id };
  };
}

/**
 * `GET /api/datasets/:id`: a dataset's metadata, columns, and rows in order, for any member of
 * its workspace (`dataset.read`). Restricting a chart never hides the dataset it uses (D9). The
 * full dataset model adds the dataset list and paged rows.
 */
export function datasetRoutes({ db }: DatasetRoutesOptions) {
  const readDataset = permissionGuard(db, "dataset.read", datasetLoader(db));

  return async function datasetPlugin(app: FastifyInstance): Promise<void> {
    app.get("/datasets/:id", { preHandler: readDataset.preHandler }, async (request) => {
      const { datasetId } = readDataset.access(request).resource;
      // One snapshot, so the rows match the revision returned with them.
      return db.$transaction(
        async (tx) => {
          const dataset = await tx.dataset.findUniqueOrThrow({
            where: { id: datasetId },
            select: { id: true, name: true, revision: true, readOnly: true, columns: true },
          });
          const rows = await tx.datasetRow.findMany({
            where: { datasetId },
            orderBy: [{ position: "asc" }, { rowId: "asc" }],
            select: { rowId: true, data: true },
          });
          return {
            dataset,
            rows: rows.map((row) => ({ id: row.rowId, data: row.data })),
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
    });
  };
}
