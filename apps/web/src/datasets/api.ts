import {
  apiSourceRefreshedSchema,
  datasetChangedSchema,
  datasetDuplicatedSchema,
  datasetListResponseSchema,
  datasetResponseSchema,
  datasetRowsResponseSchema,
  importConfirmationRequiredSchema,
  importConfirmResponseSchema,
  uploadPreviewResponseSchema,
  uploadRejectedResponseSchema,
  type DatasetSourceType,
  type DatasetSummary,
  type ImportConfirmResponse,
  type ImportIssue,
  type MappingIssue,
  type UploadPreviewResponse,
  type UploadRejectedResponse,
} from "@livecolab/shared";

export type { DatasetSummary };
export type UploadPreview = UploadPreviewResponse["upload"];
export type RejectedReport = UploadRejectedResponse["report"];

/** Uploaded files and public API sources have distinct labels (DESIGN.md: Datasets). */
export const SOURCE_LABELS: Record<DatasetSourceType, string> = {
  sample: "Sample data",
  upload: "Uploaded file",
  open_meteo: "Open-Meteo API",
  frankfurter: "Frankfurter API",
  copy: "Copy",
};

/** The file types the wizard offers; each limits the file picker to its extensions. */
export const FILE_TYPES = {
  csv: { label: "CSV", accept: ".csv,text/csv" },
  json: { label: "JSON", accept: ".json,application/json" },
  excel: { label: "Excel (.xlsx, .xls)", accept: ".xlsx,.xls" },
} as const;
export type FileType = keyof typeof FILE_TYPES;

export function datasetsPath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/datasets`;
}

export function uploadsPath(workspaceId: string): string {
  return `${datasetsPath(workspaceId)}/uploads`;
}

export function apiSourcesPath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/api-sources`;
}

export function refreshPath(datasetId: string): string {
  return `/api/api-sources/${encodeURIComponent(datasetId)}/refresh`;
}

/** Reads a successful refresh's answer. */
export function parseRefreshed(body: unknown) {
  return apiSourceRefreshedSchema.safeParse(body).data ?? null;
}

/** The new dataset's ID from `POST /api/datasets/:id/duplicate`. */
export function parseDuplicated(body: unknown): string | null {
  return datasetDuplicatedSchema.safeParse(body).data?.dataset.id ?? null;
}

export function confirmPath(uploadId: string): string {
  return `/api/uploads/${encodeURIComponent(uploadId)}/confirm`;
}

export function datasetPath(datasetId: string): string {
  return `/api/datasets/${encodeURIComponent(datasetId)}`;
}

/** Reads `{datasets}` from `GET /api/workspaces/:id/datasets`. */
export function parseDatasets(body: unknown): DatasetSummary[] | null {
  return datasetListResponseSchema.safeParse(body).data?.datasets ?? null;
}

export function parsePreview(body: unknown): UploadPreview | null {
  return uploadPreviewResponseSchema.safeParse(body).data?.upload ?? null;
}

export function parseRejected(body: unknown): RejectedReport | null {
  return uploadRejectedResponseSchema.safeParse(body).data?.report ?? null;
}

export function parseImported(body: unknown): ImportConfirmResponse | null {
  return importConfirmResponseSchema.safeParse(body).data ?? null;
}

/** The issues a confirm must acknowledge first (409 `confirmation_required`), or null. */
export function parseConfirmationRequired(body: unknown): ImportIssue[] | null {
  return importConfirmationRequiredSchema.safeParse(body).data?.issues ?? null;
}

/** The dataset's current revision when a Replace data confirm was stale (409), or null. */
export function parseDatasetChanged(body: unknown): number | null {
  return datasetChangedSchema.safeParse(body).data?.datasetRevision ?? null;
}

/** The dataset as it is now, with its first rows, for review before replacing it again. */
export interface LatestDataset {
  name: string;
  revision: number;
  updatedAt: string;
  rowCount: number;
  columns: { id: string; name: string }[];
  rows: Record<string, unknown>[];
}

export function parseLatest(dataset: unknown, rows: unknown): LatestDataset | null {
  const meta = datasetResponseSchema.safeParse(dataset).data?.dataset;
  const page = datasetRowsResponseSchema.safeParse(rows).data;
  if (meta === undefined || page === undefined) return null;
  return {
    name: meta.name,
    revision: page.revision,
    updatedAt: meta.updatedAt,
    rowCount: meta.rowCount,
    columns: meta.columns,
    rows: page.rows.map((row) => row.data),
  };
}

/** A 400's messages by field, such as `params.quotes`; empty when it has none. */
export function parseFieldErrors(body: unknown): Record<string, string> {
  if (typeof body !== "object" || body === null || !("fields" in body)) return {};
  const { fields } = body as { fields: unknown };
  if (typeof fields !== "object" || fields === null) return {};
  return Object.fromEntries(
    Object.entries(fields).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** A 400's message for one field, such as the dataset name. */
export function fieldError(body: unknown, field: string): string | undefined {
  return parseFieldErrors(body)[field];
}

const MAPPING_FIELDS: Record<string, string> = {
  "encoding.x": "X axis",
  "encoding.y": "Values",
  "encoding.series": "Series",
  "encoding.value": "Cell value",
  "filters.shared": "Shared filter",
  "comparison.joinColumnId": "Comparison join",
};

/** A mapping to redo, in words: “Values: the column is no longer a number”. */
export function describeMapping(mapping: MappingIssue): string {
  const field = MAPPING_FIELDS[mapping.field] ?? mapping.field;
  return mapping.reason === "missing"
    ? `${field}: the column is gone`
    : `${field}: the column is no longer a number`;
}

/** The file name without its extension: the default name of a new dataset. */
export function baseName(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return (dot > 0 ? fileName.slice(0, dot) : fileName).trim();
}
