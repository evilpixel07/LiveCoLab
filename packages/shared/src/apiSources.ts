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

// Open-Meteo (DATA-05, ARCHITECTURE.md section 11.3). Rules that depend on today's date (how far
// ahead a range may end) are added by the server's provider.

/** Daily variables both the forecast and archive endpoints serve (checked December 2026). */
export const OPEN_METEO_DAILY_VARIABLES = [
  "temperature_2m_max",
  "temperature_2m_min",
  "temperature_2m_mean",
  "apparent_temperature_max",
  "apparent_temperature_min",
  "precipitation_sum",
  "rain_sum",
  "snowfall_sum",
  "precipitation_hours",
  "wind_speed_10m_max",
  "wind_gusts_10m_max",
  "wind_direction_10m_dominant",
  "shortwave_radiation_sum",
  "sunshine_duration",
  "daylight_duration",
] as const;
export type OpenMeteoVariable = (typeof OPEN_METEO_DAILY_VARIABLES)[number];
/** Longest range, in days including both ends (PROPOSAL, AC-DATA-05-1). */
export const OPEN_METEO_MAX_RANGE_DAYS = 92;
/** The archive's first day. */
export const OPEN_METEO_EARLIEST_DATE = "1940-01-01";
/** Ranges starting within this many days before today use the forecast endpoint. */
export const OPEN_METEO_RECENT_DAYS = 92;
/** How far ahead a range may end: 14 days, one inside Open-Meteo's 15 (PROPOSAL). */
export const OPEN_METEO_FORECAST_DAYS_AHEAD = 14;
/** Longest place name kept for the dataset's default name. */
export const OPEN_METEO_PLACE_MAX_LENGTH = 60;

const isoDate = z.iso.date({ error: "Use a date such as 2026-12-01." });
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/** Open-Meteo parameters: a location, a date range, and variables from the allowlist. */
export const openMeteoParamsSchema = z
  .strictObject({
    latitude: z
      .number({ error: "Enter a latitude." })
      .min(-90, { error: "Latitude must be between −90 and 90." })
      .max(90, { error: "Latitude must be between −90 and 90." }),
    longitude: z
      .number({ error: "Enter a longitude." })
      .min(-180, { error: "Longitude must be between −180 and 180." })
      .max(180, { error: "Longitude must be between −180 and 180." }),
    /** A picked city's name, used only in the dataset's default name. */
    place: z
      .string()
      .trim()
      .min(1)
      .max(OPEN_METEO_PLACE_MAX_LENGTH, {
        error: `Use at most ${OPEN_METEO_PLACE_MAX_LENGTH} characters.`,
      })
      .optional(),
    startDate: isoDate.refine((date) => date >= OPEN_METEO_EARLIEST_DATE, {
      error: `Weather data starts on ${OPEN_METEO_EARLIEST_DATE}.`,
    }),
    endDate: isoDate,
    daily: z
      .array(z.enum(OPEN_METEO_DAILY_VARIABLES, { error: "Choose variables from the list." }), {
        error: "Choose at least one variable.",
      })
      .min(1, { error: "Choose at least one variable." })
      .refine((values) => new Set(values).size === values.length, {
        error: "Choose each variable once.",
      }),
  })
  .superRefine((params, ctx) => {
    if (params.endDate < params.startDate) {
      ctx.addIssue({
        code: "custom",
        path: ["endDate"],
        message: "Choose an end date on or after the start date.",
      });
      return;
    }
    const days = dayNumber(params.endDate) - dayNumber(params.startDate) + 1;
    if (days > OPEN_METEO_MAX_RANGE_DAYS) {
      ctx.addIssue({
        code: "custom",
        path: ["endDate"],
        message: `Choose at most ${OPEN_METEO_MAX_RANGE_DAYS} days.`,
      });
    }
  });
export type OpenMeteoParams = z.infer<typeof openMeteoParamsSchema>;
