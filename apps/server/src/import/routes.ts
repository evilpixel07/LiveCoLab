import { promisify } from "node:util";
import { gzip } from "node:zlib";
import fastifyMultipart, { type Multipart } from "@fastify/multipart";
import {
  UPLOAD_FILE_NAME_MAX_LENGTH,
  UPLOAD_MAX_BYTES,
  UPLOAD_PREVIEW_ROWS,
  UPLOAD_RATE_LIMIT,
  UPLOAD_TTL_MS,
  type ImportIssue,
  type UploadPreviewResponse,
  type UploadRejectedResponse,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import type { Db } from "../db.js";
import { userTokenBuckets } from "../ops/pipeline.js";
import { permissionGuard, workspaceLoader } from "../permissions/guard.js";
import { readCsv } from "./csv.js";
import { checkTable, errorIssue, type Checked, type CheckedTable } from "./table.js";

const compress = promisify(gzip);

export interface ImportRoutesOptions {
  db: Db;
  /** Uploads per user. Default: `UPLOAD_RATE_LIMIT` (10 an hour). */
  uploadLimit?: { burst: number; perSecond: number };
}

/** The extensions an upload may have (ARCHITECTURE.md section 11.1; Excel formats per D6). */
const IMPORT_EXTENSIONS = new Set(["csv", "json", "xlsx", "xls"]);

function invalidUpload(message: string) {
  return { error: "invalid_input", message } as const;
}

/**
 * The file name to keep: the part after any path, without control characters, trimmed. Null when
 * nothing is left or it is longer than `UPLOAD_FILE_NAME_MAX_LENGTH`.
 */
function cleanFileName(raw: string): string | null {
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  const name = (raw.split(/[/\\]/).at(-1) ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return name === "" || name.length > UPLOAD_FILE_NAME_MAX_LENGTH ? null : name;
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot <= 0 ? "" : fileName.slice(dot + 1).toLowerCase();
}

/** Reads the file by its extension; the parser then checks that the content matches it. */
function parseUpload(fileType: string, bytes: Buffer): Checked<CheckedTable> {
  if (!IMPORT_EXTENSIONS.has(fileType)) {
    return {
      ok: false,
      issues: [
        errorIssue("unsupported_type", "Choose a CSV, JSON, or Excel (.xlsx or .xls) file."),
      ],
    };
  }
  if (fileType !== "csv") {
    // JSON and Excel parsers come next (T031); until then they are refused plainly.
    return {
      ok: false,
      issues: [
        errorIssue(
          "unsupported_type",
          "JSON and Excel files cannot be imported yet. Save the data as CSV and try again.",
        ),
      ],
    };
  }
  const read = readCsv(bytes);
  return read.ok ? checkTable(read.value) : read;
}

/**
 * Reads the body's only part, a file in the field `file`, or says why the request is not a
 * single-file upload. The whole body is read, so a second part is noticed (and refused by the
 * parts limit) rather than ignored. `bytes` is null when the file is over `UPLOAD_MAX_BYTES`.
 */
async function readFilePart(
  parts: AsyncIterable<Multipart>,
): Promise<{ fileName: string; bytes: Buffer | null } | { invalid: string }> {
  const notOneFile = { invalid: "Attach one file in the “file” field." };
  let read: { fileName: string; bytes: Buffer | null } | undefined;
  for await (const part of parts) {
    if (read !== undefined || part.type !== "file" || part.fieldname !== "file") return notOneFile;
    const fileName = cleanFileName(part.filename);
    if (fileName === null) {
      return {
        invalid: `The file needs a name of at most ${UPLOAD_FILE_NAME_MAX_LENGTH} characters.`,
      };
    }
    try {
      read = { fileName, bytes: await part.toBuffer() };
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "FST_REQ_FILE_TOO_LARGE") {
        return { fileName, bytes: null };
      }
      throw err;
    }
  }
  return read ?? notOneFile;
}

/**
 * `POST /api/workspaces/:id/datasets/uploads` (`dataset.import`, editors and admins): one file
 * in the multipart field `file`, at most `UPLOAD_MAX_BYTES`, enforced while it streams in. The
 * file is parsed and checked, each column gets a suggested type checked against every row, and
 * only the parsed cells are kept, uncast, as a pending upload that a confirm can import until it
 * expires. A file that fails a check is answered 422 with a rejected
 * import report, which is stored; the file itself never is (PRD A8). Uploads are limited per user.
 */
export function importRoutes({ db, uploadLimit = UPLOAD_RATE_LIMIT }: ImportRoutesOptions) {
  const importData = permissionGuard(db, "dataset.import", workspaceLoader(db));
  const allowUpload = userTokenBuckets(uploadLimit);

  return async function importPlugin(app: FastifyInstance): Promise<void> {
    // Only this plugin's routes accept multipart bodies. One file part and nothing else.
    await app.register(fastifyMultipart, {
      limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 0, parts: 1, headerPairs: 20 },
    });

    app.post(
      "/workspaces/:id/datasets/uploads",
      { preHandler: importData.preHandler },
      async (request, reply) => {
        const { session, resource } = importData.access(request);
        const userId = session.user.id;
        if (!allowUpload(userId)) {
          return reply.code(429).send({
            error: "rate_limited",
            message: "You’ve uploaded too many files in the last hour. Try again later.",
          });
        }
        if (!request.isMultipart()) {
          return reply.code(400).send(invalidUpload("Send the file as multipart/form-data."));
        }
        let part: Awaited<ReturnType<typeof readFilePart>>;
        try {
          part = await readFilePart(request.parts());
        } catch (err) {
          request.log.info({ err }, "upload: malformed multipart body");
          return reply.code(400).send(invalidUpload("Attach one file in the “file” field."));
        }
        if ("invalid" in part) return reply.code(400).send(invalidUpload(part.invalid));

        const { fileName, bytes } = part;
        const fileType = extensionOf(fileName);
        const parsed: Checked<CheckedTable> =
          bytes === null
            ? {
                ok: false,
                issues: [
                  errorIssue(
                    "file_too_large",
                    `The file is larger than ${UPLOAD_MAX_BYTES / (1024 * 1024)} MB.`,
                  ),
                ],
              }
            : parseUpload(fileType, bytes);

        if (!parsed.ok) {
          const report = await db.importReport.create({
            data: {
              workspaceId: resource.workspaceId,
              status: "rejected",
              issues: parsed.issues,
              fileName,
              fileType,
              createdById: userId,
            },
            select: { id: true },
          });
          const body: UploadRejectedResponse = {
            error: "upload_rejected",
            message: parsed.issues[0]?.message ?? "The file could not be imported.",
            report: {
              id: report.id,
              status: "rejected",
              fileName,
              fileType,
              issues: parsed.issues,
            },
          };
          return reply.code(422).send(body);
        }

        const { columns, cells, issues } = parsed.value;
        const now = new Date();
        const expiresAt = new Date(now.getTime() + UPLOAD_TTL_MS);
        // Expired uploads are removed as new ones arrive; a confirm also checks the expiry.
        await db.pendingUpload.deleteMany({ where: { expiresAt: { lte: now } } });
        const upload = await db.pendingUpload.create({
          data: {
            workspaceId: resource.workspaceId,
            createdById: userId,
            fileName,
            fileType,
            columns,
            rowCount: cells.length,
            cells: await compress(JSON.stringify(cells)),
            issues,
            expiresAt,
          },
          select: { id: true },
        });
        const body: UploadPreviewResponse = {
          upload: {
            id: upload.id,
            fileName,
            fileType,
            status: issues.some((issue: ImportIssue) => issue.severity === "warning")
              ? "partial"
              : "succeeded",
            expiresAt: expiresAt.toISOString(),
            rowCount: cells.length,
            columns,
            rows: cells.slice(0, UPLOAD_PREVIEW_ROWS),
            issues,
          },
        };
        return reply.code(201).send(body);
      },
    );
  };
}
