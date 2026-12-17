import { z } from "zod";
import { datasetColumnSchema } from "./realtime.js";
import { DATASET_NAME_MAX_LENGTH } from "./imports.js";

// Public API sources (ARCHITECTURE.md section 11.3, PRD DATA-05 to DATA-07, SEC-06, SEC-10).
// Users choose a provider by name and send validated parameters; they never send a URL. The
// server calls only each provider's fixed, allowlisted origins.

/** The providers a dataset can be fetched from. */
export const API_PROVIDERS = ["open_meteo", "frankfurter"] as const;
export type ApiProviderName = (typeof API_PROVIDERS)[number];

/** A provider request's whole time budget, connection to last byte: 10 s (PROPOSAL). */
export const API_FETCH_TIMEOUT_MS = 10_000;
/** The largest provider response read: 5 MB (5 × 1024 × 1024 bytes, PROPOSAL). */
export const API_RESPONSE_MAX_BYTES = 5 * 1024 * 1024;
/** Redirects followed within a provider's own origins before giving up (PROPOSAL, D45). */
export const API_MAX_REDIRECTS = 3;
/** Sources a user may create: 20 an hour (PROPOSAL, D45), as a token bucket. */
export const API_SOURCE_CREATE_RATE_LIMIT = { burst: 20, perSecond: 20 / 3600 } as const;

/**
 * `POST /api/workspaces/:id/api-sources`: a provider by name, its parameters (checked by the
 * provider's own schema), and an optional dataset name. Any other field, such as a URL, is
 * refused.
 */
export const apiSourceCreateBodySchema = z.strictObject({
  provider: z.enum(API_PROVIDERS, { error: "Choose Open-Meteo or Frankfurter." }),
  params: z.unknown(),
  name: z
    .string()
    .trim()
    .min(1, { error: "Enter a name." })
    .max(DATASET_NAME_MAX_LENGTH, { error: `Use at most ${DATASET_NAME_MAX_LENGTH} characters.` })
    .optional(),
});
export type ApiSourceCreateBody = z.infer<typeof apiSourceCreateBodySchema>;

/** Why a provider request failed, for the stored error and the message shown. */
export const API_FAILURE_CODES = [
  "timeout",
  "too_large",
  "http_error",
  "redirect_refused",
  "invalid_response",
  "network",
] as const;
export type ApiFailureCode = (typeof API_FAILURE_CODES)[number];

/** `502 provider_failed`: the provider could not be read; nothing was created or changed. */
export const apiProviderFailedSchema = z.object({
  error: z.literal("provider_failed"),
  code: z.enum(API_FAILURE_CODES),
  message: z.string(),
  /** The provider's HTTP status, for `http_error`. */
  status: z.int().optional(),
});

/** `201` from creating a source: the new read-only dataset and where it comes from. */
export const apiSourceCreatedSchema = z.object({
  dataset: z.object({
    id: z.string(),
    name: z.string(),
    revision: z.int(),
    rowCount: z.int(),
    columns: z.array(datasetColumnSchema),
  }),
  source: z.object({
    provider: z.enum(API_PROVIDERS),
    params: z.unknown(),
    shape: z.enum(["long", "wide"]).nullable(),
    lastSuccessAt: z.string(),
    /** Whether the provider's data came from the shared cache rather than a new request. */
    fromCache: z.boolean(),
  }),
});
export type ApiSourceCreated = z.infer<typeof apiSourceCreatedSchema>;
