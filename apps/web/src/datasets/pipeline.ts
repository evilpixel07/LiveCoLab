import {
  DATASET_ROWS_PAGE,
  datasetRowsResponseSchema,
  pipelineChangedSchema,
  pipelineInvalidSchema,
  pipelineUpdateResponseSchema,
  type CellValue,
  type PipelineStep,
} from "@livecolab/shared";
import { getJson, putJson } from "../lib/api";
import { datasetPath } from "./api";

/** Raw rows for the chart editor's grid: all of them at the revision asked for, or why not. */
export type RawRowsResult =
  | { ok: true; rows: { id: string; data: Record<string, CellValue> }[] }
  | { ok: false; reason: "changed" | "failed" };

/**
 * Every row of the dataset, in order, at `revision` (the one its chart snapshot was read at),
 * a page of `DATASET_ROWS_PAGE.max` at a time. "changed" when the dataset moved past that
 * revision meanwhile, so the caller starts again from a new snapshot rather than mix the two.
 */
export async function loadDatasetRows(datasetId: string, revision: number): Promise<RawRowsResult> {
  const rows: { id: string; data: Record<string, CellValue> }[] = [];
  let cursor: string | null = null;
  try {
    do {
      const query = new URLSearchParams({
        limit: String(DATASET_ROWS_PAGE.max),
        revision: String(revision),
      });
      if (cursor !== null) query.set("cursor", cursor);
      const { status, body } = await getJson(`${datasetPath(datasetId)}/rows?${query}`);
      if (status === 409) return { ok: false, reason: "changed" };
      const page = datasetRowsResponseSchema.safeParse(body);
      if (status !== 200 || !page.success) return { ok: false, reason: "failed" };
      for (const row of page.data.rows) {
        rows.push({ id: row.id, data: row.data as Record<string, CellValue> });
      }
      cursor = page.data.nextCursor;
    } while (cursor !== null);
  } catch {
    return { ok: false, reason: "failed" };
  }
  return { ok: true, rows };
}

/**
 * The answer to a pipeline save. Every answer but `saved` hands back the `draft` as it was sent,
 * so the steps the editor was working on survive the refusal (D43): after `changed`, the editor
 * reviews `latest` and saves again from `latest.pipelineVersion`.
 */
export type PipelineSaveResult =
  | {
      kind: "saved";
      pipeline: PipelineStep[];
      pipelineVersion: number;
      datasetRevision: number;
    }
  | {
      kind: "changed";
      draft: readonly PipelineStep[];
      latest: { pipeline: PipelineStep[]; pipelineVersion: number };
    }
  | {
      kind: "invalid";
      draft: readonly PipelineStep[];
      step: { stepId: string; stepIndex: number; message: string; position?: number };
    }
  | { kind: "failed"; draft: readonly PipelineStep[]; status: number | null };

/** `PUT /api/datasets/:id/pipeline`: saves `draft` over the steps at `basePipelineVersion`. */
export async function savePipeline(
  datasetId: string,
  draft: readonly PipelineStep[],
  basePipelineVersion: number,
): Promise<PipelineSaveResult> {
  let response;
  try {
    response = await putJson(`${datasetPath(datasetId)}/pipeline`, {
      steps: draft,
      basePipelineVersion,
    });
  } catch {
    return { kind: "failed", draft, status: null };
  }
  const { status, body } = response;
  const saved = pipelineUpdateResponseSchema.safeParse(body);
  if (status === 200 && saved.success) {
    const { pipeline, pipelineVersion, datasetRevision } = saved.data;
    return { kind: "saved", pipeline, pipelineVersion, datasetRevision };
  }
  const changed = pipelineChangedSchema.safeParse(body);
  if (status === 409 && changed.success) {
    const { pipeline, pipelineVersion } = changed.data;
    return { kind: "changed", draft, latest: { pipeline, pipelineVersion } };
  }
  const invalid = pipelineInvalidSchema.safeParse(body);
  if (status === 400 && invalid.success) return { kind: "invalid", draft, step: invalid.data.step };
  return { kind: "failed", draft, status };
}
