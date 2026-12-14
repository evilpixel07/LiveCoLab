import { datasetRowsQuerySchema, type DatasetResource } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { permissionGuard, workspaceLoader, type ResourceLoader } from "../permissions/guard.js";

export interface DatasetRoutesOptions {
  db: Db;
}

const datasetParamsSchema = z.strictObject({ id: z.uuid() });

/** A page cursor: the (position, row ID) of the last row returned, base64url JSON. */
const cursorSchema = z.tuple([z.string().max(256), z.uuid()]);

function encodeCursor(position: string, rowId: string): string {
  return Buffer.from(JSON.stringify([position, rowId]), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): [string, string] | null {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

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
 * Dataset reads, for any member of the dataset's workspace (`dataset.read`). Restricting a chart
 * never hides the dataset it uses (D9).
 * - `GET /api/workspaces/:id/datasets`: the workspace's datasets, most recently updated first.
 * - `GET /api/datasets/:id`: one dataset's metadata and columns, without rows.
 * - `GET /api/datasets/:id/rows?limit&cursor&revision`: its rows in order, a page at a time.
 */
export function datasetRoutes({ db }: DatasetRoutesOptions) {
  const listDatasets = permissionGuard(db, "dataset.read", workspaceLoader(db));
  const readDataset = permissionGuard(db, "dataset.read", datasetLoader(db));

  return async function datasetPlugin(app: FastifyInstance): Promise<void> {
    app.get(
      "/workspaces/:id/datasets",
      { preHandler: listDatasets.preHandler },
      async (request) => {
        const { workspaceId } = listDatasets.access(request).resource;
        const datasets = await db.dataset.findMany({
          where: { workspaceId },
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          select: {
            id: true,
            name: true,
            sourceType: true,
            revision: true,
            rowCount: true,
            columns: true,
            readOnly: true,
            updatedAt: true,
            _count: { select: { charts: true } },
          },
        });
        return {
          datasets: datasets.map(({ columns, _count, updatedAt, ...dataset }) => ({
            ...dataset,
            columnCount: Array.isArray(columns) ? columns.length : 0,
            chartCount: _count.charts,
            updatedAt: updatedAt.toISOString(),
          })),
        };
      },
    );

    app.get("/datasets/:id", { preHandler: readDataset.preHandler }, async (request) => {
      const { datasetId } = readDataset.access(request).resource;
      const dataset = await db.dataset.findUniqueOrThrow({
        where: { id: datasetId },
        select: {
          id: true,
          name: true,
          sourceType: true,
          revision: true,
          rowCount: true,
          readOnly: true,
          columns: true,
          updatedAt: true,
        },
      });
      return { dataset: { ...dataset, updatedAt: dataset.updatedAt.toISOString() } };
    });

    app.get(
      "/datasets/:id/rows",
      { preHandler: readDataset.preHandler },
      async (request, reply) => {
        const { datasetId } = readDataset.access(request).resource;
        const query = datasetRowsQuerySchema.safeParse(request.query);
        const after =
          query.data?.cursor === undefined ? undefined : decodeCursor(query.data.cursor);
        if (!query.success || after === null) {
          return reply.code(400).send({ error: "invalid_query", message: "Invalid page request." });
        }
        const { limit, revision: expected } = query.data;
        // One snapshot, so the rows match the revision returned with them.
        const page = await db.$transaction(
          async (tx) => {
            const { revision } = await tx.dataset.findUniqueOrThrow({
              where: { id: datasetId },
              select: { revision: true },
            });
            if (expected !== undefined && expected !== revision) return { changed: revision };
            const rows = await tx.datasetRow.findMany({
              where: {
                datasetId,
                ...(after === undefined
                  ? {}
                  : {
                      OR: [
                        { position: { gt: after[0] } },
                        { position: after[0], rowId: { gt: after[1] } },
                      ],
                    }),
              },
              orderBy: [{ position: "asc" }, { rowId: "asc" }],
              take: limit + 1,
              select: { rowId: true, position: true, data: true },
            });
            return { revision, rows };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
        );
        if ("changed" in page) {
          return reply.code(409).send({
            error: "revision_changed",
            revision: page.changed,
            message:
              "The dataset changed while it was being read. Start again from the first page.",
          });
        }
        const more = page.rows.length > limit;
        const rows = more ? page.rows.slice(0, limit) : page.rows;
        const last = rows.at(-1);
        return {
          revision: page.revision,
          rows: rows.map((row) => ({ id: row.rowId, data: row.data })),
          nextCursor: more && last !== undefined ? encodeCursor(last.position, last.rowId) : null,
        };
      },
    );
  };
}
