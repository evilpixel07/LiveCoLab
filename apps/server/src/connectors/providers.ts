import type { ApiProviderName } from "@livecolab/shared";
import type { z } from "zod";

// The provider registry (ARCHITECTURE.md section 11.3, SEC-10): a fixed map from provider name
// to its allowlisted origins, parameter schema, response schema, and normalization. Users name
// a provider and send parameters; the provider builds the request URL itself from validated
// parameters, and the fetcher refuses any URL outside the provider's origins.

/** Today's date in UTC, `YYYY-MM-DD`. */
export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A column of a provider's table; `unit` comes from the provider (such as °C). */
export interface ProviderColumn {
  name: string;
  type: "number" | "string" | "date" | "boolean";
  unit?: string;
}

/** A provider response as a table: columns, then rows of cells in column order. */
export interface ProviderTable {
  columns: ProviderColumn[];
  rows: (string | number | boolean | null)[][];
  /** Requested series the provider has no values for, such as currency codes; default none. */
  missing?: string[];
}

/** The last date with at least one value, when the table's first column is a date; else null. */
export function latestDate({ columns, rows }: ProviderTable): string | null {
  if (columns[0]?.type !== "date") return null;
  let latest: string | null = null;
  for (const [date, ...cells] of rows) {
    if (typeof date !== "string" || cells.every((cell) => cell === null)) continue;
    if (latest === null || date > latest) latest = date;
  }
  return latest;
}

/** One provider, typed by its parameters `P` and its validated response `R`. */
export interface ProviderDefinition<P, R> {
  name: ApiProviderName;
  /** Allowlisted origins, such as `https://api.frankfurter.dev`. Requests go nowhere else. */
  origins: readonly string[];
  /** The provider's parameters. Strict, so unknown keys (such as a URL) are refused. */
  params: z.ZodType<P>;
  /** How long a response stays in the shared cache. */
  cacheTtlMs: number;
  /** The request URL for validated parameters, on one of `origins`. */
  url: (params: P) => URL;
  /** The response shape; anything else is `invalid_response`. */
  response: z.ZodType<R>;
  /**
   * The response as a table; null when it does not answer the request (such as a missing series);
   * or `no_rates` when it is a valid answer without any values (D47).
   */
  normalize: (response: R, params: P) => ProviderTable | "no_rates" | null;
  /** The dataset's name when the editor gives none. */
  defaultName: (params: P) => string;
  /** `long` or `wide` for providers that offer both shapes; otherwise null. */
  shape?: (params: P) => "long" | "wide" | null;
}

/**
 * A provider with its types erased, so providers of different parameter types share one
 * registry. Every entry point parses before it uses a value, so the casts below only restore
 * types those parses proved.
 */
export interface Provider {
  name: ApiProviderName;
  origins: readonly string[];
  cacheTtlMs: number;
  parseParams: (input: unknown) => z.ZodSafeParseResult<unknown>;
  url: (params: unknown) => URL;
  parseResponse: (body: unknown) => z.ZodSafeParseResult<unknown>;
  normalize: (response: unknown, params: unknown) => ProviderTable | "no_rates" | null;
  defaultName: (params: unknown) => string;
  shape: (params: unknown) => "long" | "wide" | null;
}

export function defineProvider<P, R>(definition: ProviderDefinition<P, R>): Provider {
  return {
    name: definition.name,
    origins: definition.origins,
    cacheTtlMs: definition.cacheTtlMs,
    parseParams: (input) => definition.params.safeParse(input),
    url: (params) => definition.url(params as P),
    parseResponse: (body) => definition.response.safeParse(body),
    normalize: (response, params) => definition.normalize(response as R, params as P),
    defaultName: (params) => definition.defaultName(params as P),
    shape: (params) => definition.shape?.(params as P) ?? null,
  };
}

/** The providers the server can call, by name. */
export type ProviderRegistry = Partial<Record<ApiProviderName, Provider>>;
