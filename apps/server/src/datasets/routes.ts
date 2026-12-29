import { randomUUID } from "node:crypto";
import {
  checkPipeline,
  DATASET_NAME_MAX_LENGTH,
  datasetColumnSchema,
  datasetRowsQuerySchema,
  pipelineSchema,
  pipelineUpdateBodySchema,
  isSavable,
  type DatasetResource,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import { SOURCE_STATUS_SELECT, sourceStatus } from "../connectors/status.js";
import { comparisonRooms, sendComparisonUpdated } from "../charts/comparison.js";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot } from "../ops/ordered-delivery.js";
import {
  authorize,
  permissionGuard,
  workspaceLoader,
  type ResourceLoader,
} from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { chartRoom } from "../socket/chart-room.js";
import { markChanged } from "../versions/model.js";
import { copyPipeline } from "./copy.js";
import { viewersChanged } from "../share/live.js";
import { writeDatasetSnapshot } from "./snapshots.js";

export interface DatasetRoutesOptions {
  db: Db;
}

const datasetParamsSchema = z.strictObject({ id: z.uuid() });
const storedColumnsSchema = z.array(datasetColumnSchema);

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;

/** Bounds on a pipeline save's transaction, like other dataset writes. */
const PIPELINE_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 30_000 } as const;

/** Copying up to 50,000 rows and writing their snapshot, as an import does. */
const DUPLICATE_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 120_000 } as const;
const COPY_SUFFIX = " (copy)";

/** A page cursor: the (position, row ID) of the last row returned, base64url JSON. */
const cursorSchema = z.tuple([z.string().max(256).refine(isSavable), z.uuid()]);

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
 *
 * And for editors, `PUT /api/datasets/:id/pipeline` (`dataset.pipeline`) and
 * `POST /api/datasets/:id/duplicate` (`dataset.duplicate`): see below.
 */
export function datasetRoutes({ db }: DatasetRoutesOptions) {
  const listDatasets = permissionGuard(db, "dataset.read", workspaceLoader(db));
  const readDataset = permissionGuard(db, "dataset.read", datasetLoader(db));
  const duplicateDataset = permissionGuard(db, "dataset.duplicate", datasetLoader(db));
  const savePipeline = permissionGuard(db, "dataset.pipeline", datasetLoader(db));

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
          pipeline: true,
          pipelineVersion: true,
          updatedAt: true,
          apiSource: { select: SOURCE_STATUS_SELECT },
        },
      });
      const { apiSource, updatedAt, ...rest } = dataset;
      return {
        dataset: {
          ...rest,
          updatedAt: updatedAt.toISOString(),
          source: apiSource === null ? null : sourceStatus(apiSource),
        },
      };
    });

    // "Duplicate as editable" (A6): a copy of the dataset's columns, rows, and steps that is not
    // tied to its source, so its cells can be edited and no refresh overwrites them. Columns,
    // rows, and steps get IDs of their own, and the steps name the copy's columns.
    app.post(
      "/datasets/:id/duplicate",
      { preHandler: duplicateDataset.preHandler },
      async (request, reply) => {
        const { session, resource } = duplicateDataset.access(request);
        const { datasetId, workspaceId } = resource;
        let dataset: { id: string; name: string };
        try {
          dataset = await db.$transaction(
            async (tx) => {
              if (!(await authorize(tx, session.user.id, "dataset.duplicate", resource)).ok) {
                throw new Refused(403, FORBIDDEN);
              }
              const original = await tx.dataset.findUnique({
                where: { id: datasetId, workspaceId },
                select: { name: true, columns: true, pipeline: true, rowCount: true },
              });
              if (original === null) throw new Refused(404, NOT_FOUND);
              const columns = storedColumnsSchema.parse(original.columns);
              const columnIds = new Map(columns.map((column) => [column.id, randomUUID()]));
              const pipeline = copyPipeline(pipelineSchema.parse(original.pipeline), columnIds);
              const copy = await tx.dataset.create({
                data: {
                  workspaceId,
                  name:
                    original.name.slice(0, DATASET_NAME_MAX_LENGTH - COPY_SUFFIX.length) +
                    COPY_SUFFIX,
                  columns: columns.map((column) => ({
                    ...column,
                    id: columnIds.get(column.id),
                  })) as Prisma.InputJsonValue,
                  pipeline: pipeline as unknown as Prisma.InputJsonValue,
                  rowCount: original.rowCount,
                  sourceType: "copy",
                },
                select: { id: true, name: true },
              });
              await tx.$executeRaw`
                INSERT INTO dataset_rows (dataset_id, row_id, position, data)
                SELECT ${copy.id}::uuid, gen_random_uuid(), r.position, (
                  SELECT COALESCE(jsonb_object_agg(ids.value, cell.value), '{}')
                  FROM jsonb_each(r.data) AS cell
                  JOIN jsonb_each_text(${JSON.stringify(Object.fromEntries(columnIds))}::jsonb) AS ids
                    ON ids.key = cell.key
                )
                FROM dataset_rows AS r
                WHERE r.dataset_id = ${datasetId}::uuid`;
              await writeDatasetSnapshot(tx, copy.id, "created");
              return copy;
            },
            {
              ...DUPLICATE_TRANSACTION_LIMITS,
              // One snapshot, so the copied rows match the copied columns and count.
              isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
            },
          );
        } catch (err) {
          if (err instanceof Refused) return reply.code(err.status).send(err.body);
          throw err;
        }
        return reply.code(201).send({ dataset });
      },
    );

    // Replaces the dataset's transformation steps for everyone (ARCHITECTURE.md §11.2, D43).
    // Under the dataset's revision row lock, `dataset.pipeline` is checked again against the
    // stored workspace, the save must start from the stored pipeline version, and the steps must
    // run on the dataset's columns. The dataset's revision and pipeline version advance; after
    // commit, in revision order with its operations, every chart on the dataset gets
    // `dataset:updated` and rejoins for a snapshot with the new output.
    app.put(
      "/datasets/:id/pipeline",
      { preHandler: savePipeline.preHandler },
      async (request, reply) => {
        const { session, resource } = savePipeline.access(request);
        const parsed = pipelineUpdateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const { steps, basePipelineVersion } = parsed.data;
        const { datasetId, workspaceId } = resource;
        const scopeKey = `dataset:${datasetId}`;
        const held: { slot?: DeliverySlot; ended?: boolean } = {};
        let result: {
          pipelineVersion: number;
          datasetRevision: number;
          columns: z.infer<typeof storedColumnsSchema>;
          rooms: string[];
          comparing: string[];
        };
        await app.checkpoints.ensureStarted({ datasetId });
        try {
          result = await db.$transaction(async (tx) => {
            const [locked] = await tx.$queryRaw<
              {
                revision: number;
                columns: Prisma.JsonValue;
                pipeline: Prisma.JsonValue;
                pipeline_version: number;
              }[]
            >`
              SELECT revision, columns, pipeline, pipeline_version FROM datasets
              WHERE id = ${datasetId}::uuid AND workspace_id = ${workspaceId}::uuid
              FOR UPDATE`;
            if (locked === undefined) throw new Refused(404, NOT_FOUND);
            if (!(await authorize(tx, session.user.id, "dataset.pipeline", resource)).ok) {
              throw new Refused(403, FORBIDDEN);
            }
            if (locked.pipeline_version !== basePipelineVersion) {
              throw new Refused(409, {
                error: "pipeline_changed",
                message: "Someone saved other steps first. Review them and try again.",
                pipeline: locked.pipeline,
                pipelineVersion: locked.pipeline_version,
              });
            }
            const columns = storedColumnsSchema.parse(locked.columns);
            const check = checkPipeline(columns, steps);
            if (!check.ok) {
              throw new Refused(400, {
                error: "invalid_pipeline",
                message: check.error.message,
                step: check.error,
              });
            }
            if (held.ended === true) throw new Refused(503, { error: "unavailable" });
            held.slot = app.delivery.reserve(scopeKey);
            const charts = await markChanged(tx, { datasetId }, session.user.id);
            const updated = await tx.dataset.update({
              where: { id: datasetId },
              data: {
                pipeline: steps as unknown as Prisma.InputJsonValue,
                pipelineVersion: { increment: 1 },
                revision: { increment: 1 },
              },
              select: { revision: true, pipelineVersion: true },
            });
            return {
              pipelineVersion: updated.pipelineVersion,
              datasetRevision: updated.revision,
              columns: check.columns,
              rooms: charts.map((chart) => chartRoom(chart.id)),
              comparing: await comparisonRooms(tx, datasetId),
            };
          }, PIPELINE_TRANSACTION_LIMITS);
        } catch (err) {
          // Rolled back: release the place in the delivery order without sending anything.
          held.ended = true;
          if (held.slot !== undefined) app.delivery.settle(scopeKey, held.slot, null);
          if (err instanceof Refused) return reply.code(err.status).send(err.body);
          throw err;
        }

        const { rooms, comparing, datasetRevision, pipelineVersion, columns } = result;
        if (held.slot !== undefined) {
          app.delivery.settle(scopeKey, held.slot, () => {
            if (rooms.length > 0) {
              app.io
                .to(rooms)
                .emit("dataset:updated", { datasetId, datasetRevision, reason: "pipeline" });
            }
            viewersChanged(app.io, rooms);
            sendComparisonUpdated(app.io, comparing, { datasetId, datasetRevision });
          });
        }
        return { pipeline: steps, pipelineVersion, datasetRevision, columns };
      },
    );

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
