import { z } from "zod";

// File imports (ARCHITECTURE.md section 11.1): `POST /api/workspaces/:id/datasets/uploads` parses
// a file into a preview kept for a while, and a later confirm turns it into a dataset.

/** Largest file accepted: 10 MiB, enforced while the upload streams in (PROPOSAL, AC-DATA-04-1). */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** Most columns in an imported file (PROPOSAL, AC-DATA-04-1). */
export const MAX_DATASET_COLUMNS = 50;

/** Rows of the preview returned by an upload (AC-DATA-01-1). */
export const UPLOAD_PREVIEW_ROWS = 100;

/** How long a parsed upload waits for its confirm: 30 minutes (PROPOSAL, ARCHITECTURE.md §9). */
export const UPLOAD_TTL_MS = 30 * 60 * 1000;

/** Uploads per user: 10 an hour, as a 10-upload bucket refilled evenly (PROPOSAL, SEC-07). */
export const UPLOAD_RATE_LIMIT = { burst: 10, perSecond: 10 / 3600 } as const;

/** Longest file name kept with an upload and its report, in characters. */
export const UPLOAD_FILE_NAME_MAX_LENGTH = 255;

/** Column types an import infers (ARCHITECTURE.md section 11.1, step 3). */
export const IMPORT_COLUMN_TYPES = ["number", "boolean", "date", "string"] as const;
export type ImportColumnType = (typeof IMPORT_COLUMN_TYPES)[number];

/**
 * What an issue does to the import: an `error` rejects it, a `warning` makes it partial, and a
 * `note` states an assumption the parser made.
 */
export const IMPORT_ISSUE_SEVERITIES = ["error", "warning", "note"] as const;

export const IMPORT_ISSUE_CODES = [
  // Errors: nothing is imported.
  "file_too_large",
  "unsupported_type",
  "content_mismatch",
  "empty_file",
  "no_rows",
  "unparseable",
  "too_many_rows",
  "too_many_columns",
  "cell_too_long",
  // Warnings: imported, as partial.
  "header_renamed",
  "row_length",
  "type_mismatch",
  // Notes.
  "date_day_first",
] as const;
export type ImportIssueCode = (typeof IMPORT_ISSUE_CODES)[number];

/** Rows listed in one issue; `rowCount` holds the full number when there are more. */
export const IMPORT_ISSUE_MAX_ROWS = 100;

/**
 * One finding about an uploaded file. `rows` are data row numbers, counted from 1 at the first row
 * after the header, the first `IMPORT_ISSUE_MAX_ROWS` of `rowCount` affected rows. `column` is
 * the column's name after any renaming.
 */
export const importIssueSchema = z.object({
  code: z.enum(IMPORT_ISSUE_CODES),
  severity: z.enum(IMPORT_ISSUE_SEVERITIES),
  message: z.string(),
  column: z.string().optional(),
  rows: z.array(z.number().int().positive()).optional(),
  rowCount: z.number().int().positive().optional(),
});
export type ImportIssue = z.infer<typeof importIssueSchema>;

/** A cell of the preview: text, a number, a boolean, an ISO 8601 date string, or empty. */
export const previewCellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type PreviewCell = z.infer<typeof previewCellSchema>;

/**
 * `201` from an upload: the parsed file, kept until `expiresAt` for its confirm. `status` is what
 * confirming as previewed would report: `partial` when any warning was found.
 */
export const uploadPreviewResponseSchema = z.object({
  upload: z.object({
    id: z.string(),
    fileName: z.string(),
    fileType: z.string(),
    status: z.enum(["succeeded", "partial"]),
    expiresAt: z.string(),
    rowCount: z.number().int(),
    columns: z.array(z.object({ name: z.string(), type: z.enum(IMPORT_COLUMN_TYPES) })),
    /** The first `UPLOAD_PREVIEW_ROWS` rows, one cell per column, as they would be imported. */
    rows: z.array(z.array(previewCellSchema)),
    issues: z.array(importIssueSchema),
  }),
});
export type UploadPreviewResponse = z.infer<typeof uploadPreviewResponseSchema>;

/** `422` from an upload: nothing was kept but the import report, whose issues say why. */
export const uploadRejectedResponseSchema = z.object({
  error: z.literal("upload_rejected"),
  message: z.string(),
  report: z.object({
    id: z.string(),
    status: z.literal("rejected"),
    fileName: z.string(),
    fileType: z.string(),
    issues: z.array(importIssueSchema),
  }),
});
export type UploadRejectedResponse = z.infer<typeof uploadRejectedResponseSchema>;
