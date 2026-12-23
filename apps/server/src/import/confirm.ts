import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  DATASET_NAME_MAX_LENGTH,
  castImportCell,
  mappingIssues,
  newMappingIssues,
  importConfirmBodySchema,
  previewColumnSchema,
  slashDateOrders,
  type AnnotationSummary,
  type ChartType,
  type DatasetChanged,
  type DatasetColumn,
  type DatasetResource,
  type ImportConfirmBody,
  type ImportConfirmResponse,
  type ImportConfirmationRequired,
  type ImportIssue,
  type PreviewColumn,
  type WorkspaceResource,
  type VersionCreatedPayload,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { orphanAnnotations, sendAnnotationsUpdated } from "../annotations/model.js";
import { fieldErrors } from "../auth/routes.js";
import { comparisonRooms, sendComparisonUpdated } from "../charts/comparison.js";
import type { Db } from "../db.js";
import type { BeforeDatasetReplace } from "../datasets/replaceHook.js";
import { sendVersionsCreated } from "../versions/checkpoints.js";
import { markChanged } from "../versions/model.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot } from "../ops/ordered-delivery.js";
import { authorize, permissionGuard, type ResourceLoader } from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { chartRoom } from "../socket/chart-room.js";
import { validateColumns, type RawCell } from "./table.js";
import { viewersChanged } from "../share/live.js";
import { positionKey } from "../datasets/rows.js";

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
const datasetColumnsSchema = z.array(
  z.object({ id: z.string(), name: z.string(), type: z.string() }),
);

/** A stored chart config as an object (it always is one). */
function configOf(config: Prisma.JsonValue): Record<string, unknown> {
  return typeof config === "object" && config !== null && !Array.isArray(config) ? config : {};
}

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
  previous: readonly DatasetColumn[],
): DatasetColumn[] {
  const unused = [...previous];
  return columns.map((column) => {
    const index = unused.findIndex((old) => old.name === column.name);
    const id = index < 0 ? randomUUID() : (unused.splice(index, 1)[0]?.id ?? randomUUID());
    return { id, name: column.name, type: column.type };
  });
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

/** How long a confirmed upload keeps its receipt for retries: 24 hours (PROPOSAL, D40). */
export const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

/** What a confirm answered, kept so a retry of the same request gets it again. */
const receiptSchema = z.object({
  status: z.union([z.literal(200), z.literal(201)]),
  body: z.unknown(),
});
type Receipt = { status: 200 | 201; body: ImportConfirmResponse };

/** JSON with object keys sorted, so equal requests hash equally whatever their key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const requestHash = (body: ImportConfirmBody) =>
  createHash("sha256").update(canonicalJson(body)).digest("hex");

/** The answer for an upload that already has a receipt: the same answer, or 409. */
function answerFromReceipt(
  receipt: Prisma.JsonValue,
  storedHash: string | null,
  hash: string,
): { status: number; body: unknown } {
  const parsed = receiptSchema.parse(receipt);
  if (storedHash === hash) return { status: parsed.status, body: parsed.body };
  const datasetId = (parsed.body as ImportConfirmResponse).dataset.id;
  return {
    status: 409,
    body: {
      error: "already_confirmed",
      message:
        "This upload was already imported with other choices. Upload the file again to import it differently.",
      datasetId,
    },
  };
}

/** Thrown in the transaction when the upload turned out to be confirmed already. */
class AlreadyAnswered extends Error {
  constructor(readonly answer: { status: number; body: unknown }) {
    super("already confirmed");
  }
}

const datasetChanged = (revision: number): DatasetChanged => ({
  error: "dataset_changed",
  message: "The dataset changed after you reviewed it. Review the latest data, then confirm again.",
  datasetRevision: revision,
});

/**
 * `POST /api/uploads/:uploadId/confirm` (ARCHITECTURE.md section 11.1, step 6; D38, D40): imports
 * a pending upload with the editor's column types. Only its uploader may confirm it, holding
 * `dataset.import` in its workspace (the guard); with `replaceDatasetId`, `dataset.replace` on
 * that dataset too, checked on its own, so a chart override never grants it (D1), and the
 * dataset must still be at `expectedDatasetRevision` (else 409 `dataset_changed`, upload kept).
 * Every stored row is checked again with the chosen types; issues that would lose values must be
 * acknowledged, else 409 `confirmation_required` and nothing changes.
 *
 * One transaction locks the upload, re-checks the permissions against stored records, writes the
 * dataset (new, or the replaced data under the dataset's row lock, after `beforeDatasetReplace`
 * checkpoints its charts), the snapshot of the new revision, and the import report, and turns the
 * upload into a receipt: its cells are dropped and the answer is kept for 24 hours, so a retry of
 * the same request (after a lost response) gets the same answer and nothing is imported, advanced,
 * or broadcast again. Replacing broadcasts `dataset:updated` to every chart bound to the dataset,
 * after commit and in revision order with the dataset's operations.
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
        const hash = requestHash(body);
        const upload = await db.pendingUpload.findUnique({ where: { id: resource.uploadId } });
        // Removed by the cleanup of expired uploads since the guard's check.
        if (upload === null) return reply.code(404).send(NOT_FOUND);
        if (upload.receipt !== null) {
          const answer = answerFromReceipt(upload.receipt, upload.requestHash, hash);
          return reply.code(answer.status).send(answer.body);
        }
        // Expired uploads answer 410 until the cleanup removes them, then 404.
        if (upload.expiresAt <= new Date()) return reply.code(410).send(EXPIRED);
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
        let result: {
          receipt: Receipt;
          rooms: string[];
          comparing: string[];
          orphaned: AnnotationSummary[];
          versions: VersionCreatedPayload[];
        };
        try {
          result = await db.$transaction(async (tx) => {
            // The upload's lock: a concurrent confirm of it waits here, then finds the receipt.
            const [claimed] = await tx.$queryRaw<
              { receipt: Prisma.JsonValue; request_hash: string | null; expires_at: Date }[]
            >`
              SELECT receipt, request_hash, expires_at FROM pending_uploads
              WHERE id = ${upload.id}::uuid AND created_by = ${userId}::uuid
              FOR UPDATE`;
            if (claimed === undefined) throw new Refused(404, NOT_FOUND);
            if (claimed.receipt !== null) {
              throw new AlreadyAnswered(
                answerFromReceipt(claimed.receipt, claimed.request_hash, hash),
              );
            }
            if (claimed.expires_at <= new Date()) throw new Refused(410, EXPIRED);
            // Checked again inside the transaction, so a role change that commits after the
            // guard's check cannot let a former editor import.
            const workspace: WorkspaceResource = { kind: "workspace", workspaceId };
            if (!(await authorize(tx, userId, "dataset.import", workspace)).ok) {
              throw new Refused(403, FORBIDDEN);
            }

            let datasetId: string;
            let name: string;
            let previous: DatasetColumn[] = [];
            let versions: VersionCreatedPayload[] = [];
            let charts: { id: string; title: string; type: ChartType; config: Prisma.JsonValue }[] =
              [];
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
                { name: string; revision: number; columns: Prisma.JsonValue; read_only: boolean }[]
              >`
                SELECT name, revision, columns, read_only FROM datasets
                WHERE id = ${replaceId}::uuid AND workspace_id = ${workspaceId}::uuid
                FOR UPDATE`;
              if (locked === undefined) throw new Refused(400, NO_DATASET);
              const target: DatasetResource = {
                kind: "dataset",
                workspaceId,
                datasetId: replaceId,
              };
              if (!(await authorize(tx, userId, "dataset.replace", target)).ok) {
                throw new Refused(403, FORBIDDEN);
              }
              if (locked.read_only) throw new Refused(409, READ_ONLY);
              if (locked.revision !== body.expectedDatasetRevision) {
                throw new Refused(409, datasetChanged(locked.revision));
              }
              if (held.ended === true) throw new Refused(503, { error: "unavailable" });
              held.slot = app.delivery.reserve(scopeKey);
              datasetId = replaceId;
              name = locked.name;
              previous = datasetColumnsSchema.parse(locked.columns);
              charts = await tx.chart.findMany({
                where: { datasetId },
                select: { id: true, title: true, type: true, config: true },
                orderBy: { createdAt: "asc" },
              });
              // Before anything changes, so each chart's checkpoint records what it showed.
              versions = await beforeDatasetReplace(tx, {
                datasetId,
                chartIds: charts.map((chart) => chart.id),
                reason: "import",
              });
              await markChanged(tx, { datasetId }, userId);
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
            // Mappings that worked before and that the new columns break (D40).
            const affectedCharts = charts.flatMap((chart) => {
              const config = configOf(chart.config);
              const broken = newMappingIssues(
                mappingIssues(chart.type, config, previous),
                mappingIssues(chart.type, config, finalColumns),
              );
              return broken.length === 0
                ? []
                : [{ id: chart.id, title: chart.title, mappings: broken }];
            });
            const receipt: Receipt = {
              status: replaceId === undefined ? 201 : 200,
              body: {
                dataset: { ...dataset, name, columns: finalColumns },
                report: {
                  id: report.id,
                  status,
                  fileName: upload.fileName,
                  fileType: upload.fileType,
                  issues,
                },
                affectedCharts,
              },
            };
            // The upload becomes its receipt: the parsed cells are dropped.
            await tx.pendingUpload.update({
              where: { id: upload.id },
              data: {
                cells: new Uint8Array(0),
                receipt: receipt as unknown as Prisma.InputJsonValue,
                requestHash: hash,
                expiresAt: new Date(Date.now() + RECEIPT_TTL_MS),
              },
            });
            return {
              receipt,
              versions,
              rooms: charts.map((chart) => chartRoom(chart.id)),
              comparing: replaceId === undefined ? [] : await comparisonRooms(tx, datasetId),
              // Replaced rows get new IDs: annotations on the old ones lose their target.
              orphaned:
                replaceId === undefined
                  ? []
                  : await orphanAnnotations(tx, { kind: "dataset", datasetId }),
            };
          }, CONFIRM_TRANSACTION_LIMITS);
        } catch (err) {
          // Rolled back: release the place in the delivery order without sending anything.
          held.ended = true;
          if (held.slot !== undefined) app.delivery.settle(scopeKey, held.slot, null);
          if (err instanceof AlreadyAnswered) {
            return reply.code(err.answer.status).send(err.answer.body);
          }
          if (err instanceof Refused) return reply.code(err.status).send(err.body);
          throw err;
        }

        const { receipt, rooms, comparing, orphaned, versions } = result;
        if (held.slot !== undefined) {
          const { id, revision } = receipt.body.dataset;
          app.delivery.settle(scopeKey, held.slot, () => {
            sendVersionsCreated(app.io, versions);
            if (rooms.length > 0) {
              app.io.to(rooms).emit("dataset:updated", {
                datasetId: id,
                datasetRevision: revision,
                reason: "import",
              });
            }
            viewersChanged(app.io, rooms);
            sendComparisonUpdated(app.io, comparing, { datasetId: id, datasetRevision: revision });
            sendAnnotationsUpdated(app.io, orphaned);
          });
        }
        return reply.code(receipt.status).send(receipt.body);
      },
    );
  };
}
