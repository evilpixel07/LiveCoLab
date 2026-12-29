import { z } from "zod";
import { CELL_TEXT_MAX_LENGTH } from "./charts.js";
import { mappingIssueSchema } from "./chartMappings.js";
import { datasetColumnSchema } from "./realtime.js";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// File imports (ARCHITECTURE.md section 11.1): `POST /api/workspaces/:id/datasets/uploads` parses
// a file into a preview kept for a while, and a later confirm turns it into a dataset.

/** Largest file accepted: 10 MiB, enforced while the upload streams in (PROPOSAL, AC-DATA-04-1). */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** Most columns in an imported file (PROPOSAL, AC-DATA-04-1). */
export const MAX_DATASET_COLUMNS = 50;

/** Most cells (data rows × columns) in an imported file (owner-requested, PROPOSAL value; D39). */
export const MAX_IMPORT_CELLS = 1_000_000;

/** Rows of the preview returned by an upload (AC-DATA-01-1). */
export const UPLOAD_PREVIEW_ROWS = 100;

/** How long a parsed upload waits for its confirm: 30 minutes (PROPOSAL, ARCHITECTURE.md §9). */
export const UPLOAD_TTL_MS = 30 * 60 * 1000;

/** Uploads per user: 10 an hour, as a 10-upload bucket refilled evenly (PROPOSAL, SEC-07). */
export const UPLOAD_RATE_LIMIT = { burst: 10, perSecond: 10 / 3600 } as const;

/** Longest file name kept with an upload and its report, in characters. */
export const UPLOAD_FILE_NAME_MAX_LENGTH = 255;

/** Longest Excel worksheet name; an upload may name the sheet to read (D39). */
export const UPLOAD_SHEET_NAME_MAX_LENGTH = 31;

/** The optional `sheet` field of an upload: the worksheet of an Excel file to read. */
export const uploadSheetSchema = z
  .string()
  .min(1)
  .max(UPLOAD_SHEET_NAME_MAX_LENGTH, { error: "Choose a sheet from the workbook's list." });

/** Column types an import infers (ARCHITECTURE.md section 11.1, step 3). */
export const IMPORT_COLUMN_TYPES = ["number", "boolean", "date", "string"] as const;
export type ImportColumnType = (typeof IMPORT_COLUMN_TYPES)[number];

/**
 * How a slash date such as 03/04/2024 is read: day/month/year or month/day/year. `YYYY-MM-DD` needs
 * no order. The editor chooses it per column (owner decision, D38).
 */
export const DATE_ORDERS = ["dmy", "mdy"] as const;
export type DateOrder = (typeof DATE_ORDERS)[number];

/** A column's type for casting; `dateOrder` applies to slash dates in a `date` column. */
export interface ImportColumnChoice {
  type: ImportColumnType;
  dateOrder?: DateOrder | null | undefined;
}

/** A cast cell: text, a number, a boolean, or a date as `YYYY-MM-DD` text. */
export type ImportCellValue = string | number | boolean;

// A plain decimal or scientific number: no thousands separators, currency, NaN, or Infinity.
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const SLASH_DATE_PATTERN = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

/** A decimal's value as digits and a power of ten, so two spellings of one value compare equal. */
function decimalKey(text: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return text;
  const fraction = match[3] ?? "";
  const digits = `${match[2] ?? ""}${fraction}`.replace(/^0+/, "");
  if (digits === "") return "0";
  const significant = digits.replace(/0+$/, "");
  const exponent = Number(match[4] ?? 0) - fraction.length + (digits.length - significant.length);
  return `${match[1] === "-" ? "-" : ""}${significant}e${exponent}`;
}

/**
 * Whether `text` is a number whose exact value a stored number cannot keep: more significant
 * digits than a 64-bit float holds (`12345678901234567890`, `0.30000000000000001`), or so small it
 * would become 0. Such values never cast to `number` (owner decision, D39): they are not rounded.
 */
export function numberLosesPrecision(text: string): boolean {
  if (!NUMBER_PATTERN.test(text)) return false;
  const value = Number(text);
  return Number.isFinite(value) && decimalKey(text) !== decimalKey(String(value));
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= days;
}

const isoDate = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** The orders in which `text` is a real slash date (`D/M/YYYY` or `M/D/YYYY`); empty if none. */
export function slashDateOrders(text: string): DateOrder[] {
  const match = SLASH_DATE_PATTERN.exec(text);
  if (match === null) return [];
  const [first, second, year] = match.slice(1).map(Number) as [number, number, number];
  return DATE_ORDERS.filter((order) =>
    order === "dmy" ? isCalendarDate(year, second, first) : isCalendarDate(year, first, second),
  );
}

/**
 * Casts a cell's trimmed text to its column's type, or returns undefined when it does not fit.
 * Numbers are plain decimals or scientific notation that a stored number keeps exactly (D39);
 * booleans are `true` or `false` in any case; dates are `YYYY-MM-DD` (date only), or slash
 * dates read in the column's `dateOrder` (none without one), always returned as `YYYY-MM-DD`.
 * The upload's validation, the confirm, and the import preview all cast with this one function.
 */
export function castImportCell(
  text: string,
  { type, dateOrder }: ImportColumnChoice,
): ImportCellValue | undefined {
  switch (type) {
    case "string":
      return text;
    case "number": {
      if (!NUMBER_PATTERN.test(text)) return undefined;
      const value = Number(text);
      return Number.isFinite(value) && !numberLosesPrecision(text) ? value : undefined;
    }
    case "boolean": {
      const lower = text.toLowerCase();
      return lower === "true" ? true : lower === "false" ? false : undefined;
    }
    case "date": {
      const iso = ISO_DATE_PATTERN.exec(text);
      if (iso !== null) {
        const [year, month, day] = iso.slice(1).map(Number) as [number, number, number];
        return isCalendarDate(year, month, day) ? text : undefined;
      }
      const slash = SLASH_DATE_PATTERN.exec(text);
      if (slash === null || dateOrder === null || dateOrder === undefined) return undefined;
      if (!slashDateOrders(text).includes(dateOrder)) return undefined;
      const [first, second, year] = slash.slice(1).map(Number) as [number, number, number];
      return dateOrder === "dmy" ? isoDate(year, second, first) : isoDate(year, first, second);
    }
  }
}

/**
 * What an issue does to the import: an `error` rejects it, a `warning` makes it partial, and a
 * `note` only informs. A warning with `requiresConfirmation` would lose non-empty values (a value
 * left empty, an extra value dropped); the confirm must acknowledge it first (D38).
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
  "too_many_cells",
  "truncated",
  "macros",
  "sheet_not_found",
  // Warnings: imported, as partial. `type_mismatch`, `number_precision`, and `extra_values`
  // need confirmation.
  "header_renamed",
  "type_mismatch",
  "number_precision",
  "extra_values",
  "nested_json",
  // Notes.
  "short_rows",
  "date_order",
  "formula_values",
] as const;
export type ImportIssueCode = (typeof IMPORT_ISSUE_CODES)[number];

/** Rows listed in one issue; `rowCount` holds the full number when there are more. */
export const IMPORT_ISSUE_MAX_ROWS = 100;

/** Distinct example values an issue quotes, each cut to `IMPORT_ISSUE_VALUE_MAX_LENGTH`. */
export const IMPORT_ISSUE_MAX_VALUES = 5;
export const IMPORT_ISSUE_VALUE_MAX_LENGTH = 100;

/**
 * One finding about an uploaded file. `rows` are data row numbers, counted from 1 at the first row
 * after the header, the first `IMPORT_ISSUE_MAX_ROWS` of `rowCount` affected rows. `column` is
 * the column's name after any renaming. `values` quotes some of the values the issue is about,
 * such as the ones that would be left empty.
 */
export const importIssueSchema = z.object({
  code: z.enum(IMPORT_ISSUE_CODES),
  severity: z.enum(IMPORT_ISSUE_SEVERITIES),
  message: z.string(),
  column: z.string().optional(),
  rows: z.array(z.number().int().positive()).optional(),
  rowCount: z.number().int().positive().optional(),
  values: z.array(z.string()).optional(),
  requiresConfirmation: z.literal(true).optional(),
});
export type ImportIssue = z.infer<typeof importIssueSchema>;

/** A cell of the preview as the file has it, trimmed, or null when empty. Nothing is cast yet. */
export const previewCellSchema = z.string().nullable();
export type PreviewCell = z.infer<typeof previewCellSchema>;

/**
 * A column of the preview with its suggested type. `dateOrder` is present when a `date` column
 * has slash dates: the order the values settle, or null when they fit both and the editor must
 * choose.
 */
export const previewColumnSchema = z.object({
  name: z.string(),
  type: z.enum(IMPORT_COLUMN_TYPES),
  dateOrder: z.enum(DATE_ORDERS).nullable().optional(),
});
export type PreviewColumn = z.infer<typeof previewColumnSchema>;

/**
 * `201` from an upload: the parsed file, kept until `expiresAt` for its confirm. Column types are
 * suggestions, already checked against every row: values that would not fit are listed in issues
 * that need confirmation. `status` is what confirming as suggested would report: `partial` when
 * any warning was found.
 */
export const uploadPreviewResponseSchema = z.object({
  upload: z.object({
    id: z.string(),
    fileName: z.string(),
    fileType: z.string(),
    status: z.enum(["succeeded", "partial"]),
    expiresAt: z.string(),
    rowCount: z.number().int(),
    columns: z.array(previewColumnSchema),
    /** The first `UPLOAD_PREVIEW_ROWS` rows, one cell per column, as the file has them. */
    rows: z.array(z.array(previewCellSchema)),
    issues: z.array(importIssueSchema),
    /** Excel only: every worksheet, for the sheet picker, and the one read. */
    sheets: z.array(z.string()).optional(),
    sheet: z.string().optional(),
  }),
});
export type UploadPreviewResponse = z.infer<typeof uploadPreviewResponseSchema>;

/** Longest dataset name, after trimming (PROPOSAL, D40). */
export const DATASET_NAME_MAX_LENGTH = 100;

/** The issues that lose non-empty values, which a confirm must acknowledge (D38, D39). */
export const CONFIRMABLE_ISSUE_CODES = [
  "type_mismatch",
  "number_precision",
  "extra_values",
] as const;

/** Acknowledges one issue that loses values: by its code and, for column issues, its column. */
export const importAcknowledgementSchema = z.strictObject({
  code: z.enum(CONFIRMABLE_ISSUE_CODES),
  column: z.string().max(CELL_TEXT_MAX_LENGTH).refine(isSavable, UNSAVABLE_TEXT).optional(),
});
export type ImportAcknowledgement = z.infer<typeof importAcknowledgementSchema>;

/**
 * `POST /api/uploads/:uploadId/confirm`: the editor's type for each column of the upload, in
 * order, with the order of slash dates for a `date` column that has them (required there), and
 * an acknowledgement of each issue that loses values with those types. With `replaceDatasetId`
 * the upload replaces that dataset's data (Replace data), but only if the dataset is still at
 * `expectedDatasetRevision`, the revision the editor reviewed; otherwise it creates a dataset
 * named `name`, or the file name without its extension.
 */
export const importConfirmBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(1, { error: "Enter a name." })
      .max(DATASET_NAME_MAX_LENGTH, {
        error: `Use at most ${DATASET_NAME_MAX_LENGTH} characters.`,
      })
      .refine(isSavable, UNSAVABLE_TEXT)
      .optional(),
    replaceDatasetId: z.uuid({ error: "Choose a dataset in this workspace." }).optional(),
    expectedDatasetRevision: z.int().positive().optional(),
    columns: z
      .array(
        z.strictObject({
          type: z.enum(IMPORT_COLUMN_TYPES),
          dateOrder: z.enum(DATE_ORDERS).optional(),
        }),
      )
      .min(1)
      .max(MAX_DATASET_COLUMNS),
    acknowledge: z
      .array(importAcknowledgementSchema)
      .max(MAX_DATASET_COLUMNS + 1)
      .default([]),
  })
  .refine((body) => body.name === undefined || body.replaceDatasetId === undefined, {
    path: ["name"],
    error: "Replacing data keeps the dataset’s name.",
  })
  .refine(
    (body) =>
      (body.replaceDatasetId === undefined) === (body.expectedDatasetRevision === undefined),
    {
      path: ["expectedDatasetRevision"],
      error: "Replacing data needs the dataset revision you reviewed, and only then.",
    },
  );
export type ImportConfirmBody = z.infer<typeof importConfirmBodySchema>;

/** A stored import report, as the confirm and the upload return it. */
export const importReportSchema = z.object({
  id: z.string(),
  status: z.enum(["succeeded", "partial", "rejected"]),
  fileName: z.string(),
  fileType: z.string(),
  issues: z.array(importIssueSchema),
});
export type ImportReport = z.infer<typeof importReportSchema>;

/** A chart whose mappings a change broke: by a removed column, or a column no longer a number. */
export const affectedChartSchema = z.object({
  id: z.string(),
  title: z.string(),
  mappings: z.array(mappingIssueSchema),
});
export type AffectedChart = z.infer<typeof affectedChartSchema>;

/**
 * `201` (a new dataset) or `200` (Replace data) from a confirm: the dataset as imported and the
 * stored report, `succeeded` or `partial` (imported with warnings). After Replace data,
 * `affectedCharts` lists the charts using the dataset whose mappings it broke (D40). A retry of
 * the same request gets this same answer again (D40).
 */
export const importConfirmResponseSchema = z.object({
  dataset: z.object({
    id: z.string(),
    name: z.string(),
    revision: z.number().int(),
    rowCount: z.number().int(),
    columns: z.array(datasetColumnSchema),
  }),
  report: importReportSchema,
  affectedCharts: z.array(affectedChartSchema),
});
export type ImportConfirmResponse = z.infer<typeof importConfirmResponseSchema>;

/**
 * `409` from a confirm: with the chosen types, these issues would lose values and were not
 * acknowledged. Nothing was imported; the upload is still pending.
 */
export const importConfirmationRequiredSchema = z.object({
  error: z.literal("confirmation_required"),
  message: z.string(),
  issues: z.array(importIssueSchema),
});
export type ImportConfirmationRequired = z.infer<typeof importConfirmationRequiredSchema>;

/**
 * `409` from a Replace data confirm: the dataset is no longer at `expectedDatasetRevision`.
 * Nothing changed and the upload is still pending; review the dataset at `datasetRevision`, then
 * confirm again with it.
 */
export const datasetChangedSchema = z.object({
  error: z.literal("dataset_changed"),
  message: z.string(),
  datasetRevision: z.number().int(),
});
export type DatasetChanged = z.infer<typeof datasetChangedSchema>;

/** `409` from a confirm: the upload was already confirmed with a different request. */
export const alreadyConfirmedSchema = z.object({
  error: z.literal("already_confirmed"),
  message: z.string(),
  datasetId: z.string(),
});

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
