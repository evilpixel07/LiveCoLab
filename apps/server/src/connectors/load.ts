import { createHash } from "node:crypto";
import { CELL_TEXT_MAX_LENGTH, MAX_DATASET_COLUMNS, MAX_DATASET_ROWS } from "@livecolab/shared";
import type { Db } from "../db.js";
import { fitsColumn } from "../ops/pipeline.js";
import {
  DEFAULT_FETCH_LIMITS,
  failureMessage,
  fetchProviderJson,
  type FetchLimits,
  type ProviderFailure,
} from "./fetch.js";
import type { Provider, ProviderTable } from "./providers.js";

// Reads a provider's data through the shared cache (ARCHITECTURE.md section 11.3, AC-DATA-07-3):
// an identical request within the provider's cache lifetime reuses the stored response and makes
// no outbound call. Only validated responses are cached, keyed by provider and a hash of the
// parsed parameters.

/** JSON with object keys sorted, so equal parameters always hash the same. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : inner,
  );
}

/** The cache key of validated parameters: SHA-256 of their canonical JSON. */
export function paramsHash(params: unknown): string {
  return createHash("sha256").update(canonicalJson(params)).digest("hex");
}

export type LoadResult =
  | { ok: true; table: ProviderTable; fromCache: boolean; fetchedAt: Date }
  | { ok: false; failure: ProviderFailure };

export interface LoadOptions {
  /** False skips the cache (Refresh, T040); the new response still replaces the cached one. */
  useCache?: boolean;
  limits?: FetchLimits;
  now?: () => Date;
}

/** Why a provider's table cannot be stored as a dataset, or null when it can. */
function tableProblem(table: ProviderTable): string | null {
  const { columns, rows } = table;
  if (columns.length === 0 || columns.length > MAX_DATASET_COLUMNS) return "column count";
  if (new Set(columns.map((column) => column.name)).size !== columns.length) return "names";
  if (rows.length > MAX_DATASET_ROWS) return "row count";
  for (const row of rows) {
    if (row.length !== columns.length) return "row width";
    for (const [index, cell] of row.entries()) {
      const column = columns[index];
      if (column === undefined || !fitsColumn(column.type, cell)) return "cell type";
      if (typeof cell === "string" && cell.length > CELL_TEXT_MAX_LENGTH) return "cell length";
      if (typeof cell === "number" && !Number.isFinite(cell)) return "number";
    }
  }
  return null;
}

/**
 * The provider's table for validated `params`: from the cache when an unexpired response is
 * stored (and `useCache` is not false), otherwise from one request whose validated response is
 * then cached. A response that fails the provider's schema, or whose table cannot be a dataset,
 * is `invalid_response`; a valid answer without values is `no_rates`, its own outcome (D47).
 * Neither is cached, so rates published later are found by the next request.
 */
export async function loadProviderTable(
  db: Db,
  provider: Provider,
  params: unknown,
  { useCache = true, limits = DEFAULT_FETCH_LIMITS, now = () => new Date() }: LoadOptions = {},
): Promise<LoadResult> {
  const hash = paramsHash(params);
  const key = { provider: provider.name, paramsHash: hash };
  const invalid: LoadResult = {
    ok: false,
    failure: { code: "invalid_response", message: failureMessage("invalid_response", limits) },
  };

  if (useCache) {
    const cached = await db.apiCache.findUnique({ where: { provider_paramsHash: key } });
    if (cached !== null && cached.expiresAt > now()) {
      const response = provider.parseResponse(cached.body);
      if (response.success) {
        const table = provider.normalize(response.data, params);
        if (table !== null && table !== "no_rates" && tableProblem(table) === null) {
          return { ok: true, table, fromCache: true, fetchedAt: cached.fetchedAt };
        }
      }
    }
  }

  // Taken before the request: a slow answer is as old as its request, however late it arrives.
  const fetchedAt = now();
  const fetched = await fetchProviderJson(provider.url(params), provider.origins, limits);
  if (!fetched.ok) return fetched;
  const response = provider.parseResponse(fetched.body);
  if (!response.success) return invalid;
  const table = provider.normalize(response.data, params);
  if (table === "no_rates") {
    return {
      ok: false,
      failure: { code: "no_rates", message: failureMessage("no_rates", limits) },
    };
  }
  if (table === null || tableProblem(table) !== null) return invalid;

  const expiresAt = new Date(fetchedAt.getTime() + provider.cacheTtlMs);
  // Expired entries go when a new one is written, so the table holds only live responses.
  await db.apiCache.deleteMany({ where: { expiresAt: { lte: fetchedAt } } });
  // The answer to a request that started later is never replaced by this one.
  await db.$executeRaw`
    INSERT INTO api_cache (provider, params_hash, body, fetched_at, expires_at)
    VALUES (${provider.name}::api_provider, ${hash}, ${JSON.stringify(response.data)}::jsonb,
            ${fetchedAt}, ${expiresAt})
    ON CONFLICT (provider, params_hash) DO UPDATE
    SET body = EXCLUDED.body, fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at
    WHERE api_cache.fetched_at <= EXCLUDED.fetched_at`;
  return { ok: true, table, fromCache: false, fetchedAt };
}
