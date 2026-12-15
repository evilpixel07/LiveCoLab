import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  DATASET_NAME_MAX_LENGTH,
  castImportCell,
  importConfirmBodySchema,
  previewColumnSchema,
  slashDateOrders,
  type DatasetColumn,
  type DatasetResource,
  type ImportConfirmBody,
  type ImportConfirmResponse,
  type ImportConfirmationRequired,
  type ImportIssue,
  type PreviewColumn,
  type WorkspaceResource,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import type { Db } from "../db.js";
import type { BeforeDatasetReplace } from "../datasets/replaceHook.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot } from "../ops/ordered-delivery.js";
import { authorize, permissionGuard, type ResourceLoader } from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { chartRoom } from "../socket/chart-room.js";
import { validateColumns, type RawCell } from "./table.js";

const decompress = promisify(gunzip);

/**
 * How long a confirm may wait for a connection and then run: 10 s and 120 s (PROPOSAL, D40).
 * Writing 50,000 rows and their snapshot takes a few seconds; the margin covers a busy database.
 */
export const CONFIRM_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 120_000 } as const;

/** Rows per insert statement while writing an import. */
const INSERT_BATCH = 1000;

export interface ImportConfirmRoutesOptions {
  db: Db;
  beforeDatasetReplace: BeforeDatasetReplace;
}

type UploadResource = WorkspaceResource & { uploadId: string };

const uploadParamsSchema = z.strictObject({ uploadId: z.uuid() });
const storedColumnsSchema = z.array(previewColumnSchema);
const storedIssuesSchema = z.array(z.looseObject({ code: z.string() }));
const datasetColumnsSchema = z.array(z.looseObject({ id: z.string(), name: z.string() }));

/**
 * Loads the pending upload named by `:uploadId` with its stored workspace, only for the user who
 * uploaded it: anyone else's upload looks the same as one that does not exist.
 */
function uploadLoader(db: Db): ResourceLoader<UploadResource> {
  return async (request, caller) => {
    const params = uploadParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const upload = await db.pendingUpload.findUnique({
      where: { id: params.data.uploadId },
      select: { id: true, workspaceId: true, createdById: true },
    });
    if (upload?.createdById !== caller.user.id) return null;
    return { kind: "workspace", workspaceId: upload.workspaceId, uploadId: upload.id };
  };
}

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const EXPIRED = {
  error: "upload_expired",
  message: "This upload expired after 30 minutes. Upload the file again.",
} as const;
const NO_DATASET = {
  error: "invalid_input",
  fields: { replaceDatasetId: "Choose a dataset in this workspace." },
} as const;
const READ_ONLY = {
  error: "read_only",
  message: "This dataset comes from a public source, so its data can’t be replaced.",
} as const;

/** The file name without its extension, as a dataset name. */
function nameFromFile(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const base = (dot > 0 ? fileName.slice(0, dot) : fileName).trim();
  return (base === "" ? fileName : base).slice(0, DATASET_NAME_MAX_LENGTH);
}

/**
 * The editor's columns: each stored column with the chosen type, and for a `date` column with
 * slash dates the chosen order, which it must have. Null with field errors when one is missing.
 */
function chosenColumns(
  stored: readonly PreviewColumn[],
  choices: ImportConfirmBody["columns"],
  cells: readonly RawCell[][],
): { columns: PreviewColumn[] } | { fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  if (choices.length !== stored.length) {
    return { fields: { columns: `Choose a type for each of the ${stored.length} columns.` } };
  }
  const columns = stored.map((column, index): PreviewColumn => {
    const choice = choices[index] as ImportConfirmBody["columns"][number];
    if (choice.type !== "date") return { name: column.name, type: choice.type };
    const hasSlashDates = cells.some((row) => {
      const cell = row[index];
      return cell !== null && cell !== undefined && slashDateOrders(cell).length > 0;
    });
    if (!hasSlashDates) return { name: column.name, type: "date" };
    if (choice.dateOrder === undefined) {
      fields[`columns.${index}.dateOrder`] =
        `Choose whether dates in "${column.name}" are day/month/year or month/day/year.`;
    }
    return { name: column.name, type: "date", dateOrder: choice.dateOrder ?? null };
  });
  return Object.keys(fields).length > 0 ? { fields } : { columns };
}

/** The issues that lose values and that the request did not acknowledge. */
function unacknowledged(issues: readonly ImportIssue[], body: ImportConfirmBody): ImportIssue[] {
  return issues.filter(
    (issue) =>
      issue.requiresConfirmation === true &&
      !body.acknowledge.some(
        (ack) => ack.code === issue.code && (ack.column ?? null) === (issue.column ?? null),
      ),
  );
}

/** The dataset's columns: same-named columns of a replaced dataset keep their IDs (D40). */
function datasetColumns(
  columns: readonly PreviewColumn[],
  previous: readonly { id: string; name: string }[],
): DatasetColumn[] {
  const unused = [...previous];
  return columns.map((column) => {
    const index = unused.findIndex((old) => old.name === column.name);
    const id = index < 0 ? randomUUID() : (unused.splice(index, 1)[0]?.id ?? randomUUID());
    return { id, name: column.name, type: column.type };
  });
}

/** Sortable, spaced position keys, as for every other dataset (000000001000, 000000002000, …). */
function positionKey(index: number): string {
  return String((index + 1) * 1000).padStart(12, "0");
}

async function insertRows(
  tx: Prisma.TransactionClient,
  datasetId: string,
  ids: readonly string[],
  columns: readonly PreviewColumn[],
  cells: readonly RawCell[][],
): Promise<void> {
  for (let start = 0; start < cells.length; start += INSERT_BATCH) {
    const batch = cells.slice(start, start + INSERT_BATCH).map((row, offset) => {
      const data: Record<string, string | number | boolean | null> = {};
      columns.forEach((column, index) => {
        const cell = row[index] ?? null;
        data[ids[index] as string] = cell === null ? null : (castImportCell(cell, column) ?? null);
      });
      return { datasetId, rowId: randomUUID(), position: positionKey(start + offset), data };
    });
    await tx.datasetRow.createMany({ data: batch });
  }
}

/**
 * `POST /api/uploads/:uploadId/confirm` (ARCHITECTURE.md section 11.1, step 6; D38, D40): imports
 * a pending upload with the editor's column types. Only its uploader may confirm it, holding
 * `dataset.import` in its workspace (the guard); with `replaceDatasetId`, `dataset.replace` on
 * that dataset too, checked on its own, so a chart override never grants it (D1). Every stored
 * row is checked again with the chosen types; issues that would lose values must be acknowledged,
 * else 409 `confirmation_required` and nothing changes.
 *
 * One transaction claims the upload, re-checks the permissions against stored records, writes the
 * dataset (new, or the replaced data under the dataset's row lock, after `beforeDatasetReplace`
 * checkpoints its charts), the snapshot of the new revision, and the import report. Replacing
 * broadcasts `dataset:updated` to every chart bound to the dataset, after commit and in revision
 * order with the dataset's operations.
 */
export function importConfirmRoutes({ db, beforeDatasetReplace }: ImportConfirmRoutesOptions) {
  const importData = permissionGuard(db, "dataset.import", uploadLoader(db));

  return async function importConfirmPlugin(app: FastifyInstance): Promise<void> {
    app.post(
      "/uploads/:uploadId/confirm",
      { preHandler: importData.preHandler },
      async (request, reply) => {
        const { session, resource } = importData.access(request);
        const userId = session.user.id;
        const parsed = importConfirmBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const body = parsed.data;
        const upload = await db.pendingUpload.findUnique({ where: { id: resource.uploadId } });
        // Confirmed by another request since the guard's check.
        if (upload === null) return reply.code(404).send(NOT_FOUND);
        if (upload.expiresAt <= new Date()) {
          await db.pendingUpload.deleteMany({ where: { id: upload.id } });
          return reply.code(410).send(EXPIRED);
        }
        const stored = storedColumnsSchema.parse(upload.columns);
        const cells = JSON.parse((await decompress(upload.cells)).toString("utf8")) as RawCell[][];
        const chosen = chosenColumns(stored, body.columns, cells);
        if ("fields" in chosen) {
          return reply.code(400).send({ error: "invalid_input", fields: chosen.fields });
        }
        const { columns } = chosen;

        // The parser's findings stay; the type checks are redone with the editor's choices.
        const retyped = new Set(["type_mismatch", "number_precision", "date_order"]);
        const issues = [
          ...(storedIssuesSchema.parse(upload.issues) as ImportIssue[]).filter(
            (issue) => !retyped.has(issue.code),
          ),
          ...validateColumns(columns, cells, "confirm"),
        ];
        const missing = unacknowledged(issues, body);
        if (missing.length > 0) {
          const conflict: ImportConfirmationRequired = {
            error: "confirmation_required",
            message:
              "Importing with these types would leave some values empty or drop them. Confirm each issue, or change the types.",
            issues: missing,
          };
          return reply.code(409).send(conflict);
        }
        const status = issues.some((issue) => issue.severity === "warning")
          ? "partial"
          : "succeeded";

        const { workspaceId } = resource;
        const replaceId = body.replaceDatasetId;
        const scopeKey = `dataset:${replaceId ?? ""}`;
        const held: { slot?: DeliverySlot; ended?: boolean } = {};
        let result: { response: ImportConfirmResponse; rooms: string[] };
        try {
          result = await db.$transaction(async (tx) => {
            // Claims the upload: a second confirm of it finds nothing to delete.
            const claimed = await tx.pendingUpload.deleteMany({
              where: { id: upload.id, createdById: userId },
            });
            if (claimed.count === 0) throw new Refused(404, NOT_FOUND);
            // Checked again inside the transaction, so a role change that commits after the
            // guard's check cannot let a former editor import.
            const workspace: WorkspaceResource = { kind: "workspace", workspaceId };
            if (!(await authorize(tx, userId, "dataset.import", workspace)).ok) {
              throw new Refused(403, FORBIDDEN);
            }

            let datasetId: string;
            let name: string;
            let previous: { id: string; name: string }[] = [];
            let rooms: string[] = [];
            if (replaceId === undefined) {
              name = body.name ?? nameFromFile(upload.fileName);
              datasetId = (
                await tx.dataset.create({
                  data: { workspaceId, name, columns: [], sourceType: "upload" },
                  select: { id: true },
                })
              ).id;
            } else {
              // The dataset's revision row lock: its operations wait until this commits. The
              // workspace comes from the upload, so another workspace's dataset is not found.
              const [locked] = await tx.$queryRaw<
                { name: string; columns: Prisma.JsonValue; read_only: boolean }[]
              >`
                SELECT name, columns, read_only FROM datasets
                WHERE id = ${replaceId}::uuid AND workspace_id = ${workspaceId}::uuid
                FOR UPDATE`;
              if (locked === undefined) throw new Refused(400, NO_DATASET);
              if (held.ended === true) throw new Refused(503, { error: "unavailable" });
              held.slot = app.delivery.reserve(scopeKey);
              const target: DatasetResource = {
                kind: "dataset",
                workspaceId,
                datasetId: replaceId,
              };
              if (!(await authorize(tx, userId, "dataset.replace", target)).ok) {
                throw new Refused(403, FORBIDDEN);
              }
              if (locked.read_only) throw new Refused(409, READ_ONLY);
              datasetId = replaceId;
              name = locked.name;
              previous = datasetColumnsSchema.parse(locked.columns);
              const charts = await tx.chart.findMany({
                where: { datasetId },
                select: { id: true },
              });
              // Before anything changes, so each chart's checkpoint records what it showed.
              await beforeDatasetReplace(tx, {
                datasetId,
                chartIds: charts.map((chart) => chart.id),
                reason: "import",
              });
              rooms = charts.map((chart) => chartRoom(chart.id));
              await tx.datasetRow.deleteMany({ where: { datasetId } });
            }

            const finalColumns = datasetColumns(columns, previous);
            await insertRows(
              tx,
              datasetId,
              finalColumns.map((column) => column.id),
              columns,
              cells,
            );
            const dataset = await tx.dataset.update({
              where: { id: datasetId },
              data: {
                columns: finalColumns,
                rowCount: cells.length,
                sourceType: "upload",
                ...(replaceId === undefined ? {} : { revision: { increment: 1 } }),
              },
              select: { id: true, name: true, revision: true, rowCount: true },
            });
            await writeDatasetSnapshot(tx, datasetId, "import");
            const report = await tx.importReport.create({
              data: {
                workspaceId,
                datasetId,
                status,
                issues,
                fileName: upload.fileName,
                fileType: upload.fileType,
                createdById: userId,
              },
              select: { id: true },
            });
            return {
              response: {
                dataset: { ...dataset, name, columns: finalColumns },
                report: {
                  id: report.id,
                  status,
                  fileName: upload.fileName,
                  fileType: upload.fileType,
                  issues,
                },
              },
              rooms,
            };
          }, CONFIRM_TRANSACTION_LIMITS);
        } catch (err) {
          // Rolled back: release the place in the delivery order without sending anything.
          held.ended = true;
          if (held.slot !== undefined) app.delivery.settle(scopeKey, held.slot, null);
          if (err instanceof Refused) return reply.code(err.status).send(err.body);
          throw err;
        }

        const { response, rooms } = result;
        if (held.slot !== undefined) {
          const { id, revision } = response.dataset;
          app.delivery.settle(scopeKey, held.slot, () => {
            if (rooms.length > 0) {
              app.io.to(rooms).emit("dataset:updated", {
                datasetId: id,
                datasetRevision: revision,
                reason: "import",
              });
            }
          });
        }
        return reply.code(replaceId === undefined ? 201 : 200).send(response);
      },
    );
  };
}
