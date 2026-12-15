import { createHash } from "node:crypto";
import {
  applyPipeline,
  pipelineSchema,
  type PipelineOutput,
  type PipelineStep,
  type TableColumn,
  type TableRow,
} from "@livecolab/shared";

declare module "fastify" {
  interface FastifyInstance {
    /** Pipeline outputs by dataset, revision, and steps (`transformedOutput`). */
    outputCache: OutputCache;
  }
}

/**
 * Budget for cached pipeline outputs on each server instance: 100 MB (D43, owner-decided as a
 * starting value). Entries are measured by the UTF-8 byte size of their JSON, an estimate of what
 * they hold, not a limit on the process's actual memory.
 */
export const OUTPUT_CACHE_MAX_BYTES = 100 * 1024 * 1024;

/** A hash of the steps in order, as parsed, so the same steps always give the same cache key. */
export function pipelineHash(steps: readonly PipelineStep[]): string {
  return createHash("sha256").update(JSON.stringify(steps)).digest("base64url");
}

interface Entry {
  datasetId: string;
  revision: number;
  output: PipelineOutput;
  bytes: number;
}

/**
 * Pipeline outputs in this instance's memory, keyed by `(datasetId, datasetRevision, stepsHash)`,
 * least recently used dropped first once their estimated size passes `maxBytes`. An output
 * larger than the whole budget by itself is not kept. Every change to a
 * dataset's rows, columns, or steps advances its revision, so an entry never goes stale: storing
 * a newer revision drops the dataset's older ones, and the rest age out.
 */
export class OutputCache {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  /** Reads answered from memory and reads that ran the steps, for tests and diagnostics. */
  readonly stats = { hits: 0, misses: 0 };

  constructor(private readonly maxBytes = OUTPUT_CACHE_MAX_BYTES) {}

  get size(): number {
    return this.entries.size;
  }

  get(datasetId: string, revision: number, stepsHash: string): PipelineOutput | undefined {
    const key = `${datasetId}:${revision}:${stepsHash}`;
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    // Most recently used last.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.output;
  }

  set(datasetId: string, revision: number, stepsHash: string, output: PipelineOutput): void {
    // The serialized UTF-8 size: an estimate of the entry, not of the memory it takes.
    const bytes = Buffer.byteLength(JSON.stringify(output), "utf8");
    for (const [key, entry] of this.entries) {
      if (entry.datasetId === datasetId && entry.revision < revision) this.remove(key);
    }
    if (bytes > this.maxBytes) return;
    const key = `${datasetId}:${revision}:${stepsHash}`;
    this.remove(key);
    this.entries.set(key, { datasetId, revision, output, bytes });
    this.bytes += bytes;
    for (const oldest of this.entries.keys()) {
      if (this.bytes <= this.maxBytes) break;
      this.remove(oldest);
    }
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }
}

/**
 * The dataset's rows after its stored steps, at `revision`: from the cache when these steps ran
 * on this revision before (without reading the rows), otherwise computed and cached. Null when
 * there are no steps (the raw rows are the output). Steps that no longer parse, after a change to
 * the schema, are reported as an error on the first step rather than thrown.
 */
export async function transformedOutput(
  cache: OutputCache,
  dataset: { id: string; revision: number; pipeline: unknown; columns: readonly TableColumn[] },
  /** The dataset's rows at `revision`; read only when the output is not cached. */
  readRows: () => Promise<readonly TableRow[]>,
): Promise<PipelineOutput | null> {
  if (Array.isArray(dataset.pipeline) && dataset.pipeline.length === 0) return null;
  const parsed = pipelineSchema.safeParse(dataset.pipeline);
  if (!parsed.success) {
    return {
      ok: false,
      error: { stepId: "", stepIndex: 0, message: "The saved steps cannot be read." },
    };
  }
  const hash = pipelineHash(parsed.data);
  const cached = cache.get(dataset.id, dataset.revision, hash);
  if (cached !== undefined) {
    cache.stats.hits += 1;
    return cached;
  }
  cache.stats.misses += 1;
  const rows = await readRows();
  const result = applyPipeline({ columns: [...dataset.columns], rows: [...rows] }, parsed.data);
  const output: PipelineOutput = result.ok
    ? {
        ok: true,
        columns: result.table.columns,
        rows: result.table.rows.map((row) => ({
          id: row.id,
          data: row.data as Record<string, string | number | boolean | null>,
        })),
      }
    : { ok: false, error: result.error };
  cache.set(dataset.id, dataset.revision, hash, output);
  return output;
}
