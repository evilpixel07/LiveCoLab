import { z } from "zod";
import { API_PROVIDERS, apiSourceStatusSchema, FRANKFURTER_GROUPS } from "./apiSourceStatus.js";
import { datasetColumnSchema } from "./realtime.js";
import { DATASET_NAME_MAX_LENGTH } from "./imports.js";

// Public API sources (ARCHITECTURE.md section 11.3, PRD DATA-05 to DATA-07, SEC-06, SEC-10).
// Users choose a provider by name and send validated parameters; they never send a URL. The
// server calls only each provider's fixed, allowlisted origins.

/** A provider request's whole time budget, connection to last byte: 10 s (PROPOSAL). */
export const API_FETCH_TIMEOUT_MS = 10_000;
/** The largest provider response read: 5 MB (5 × 1024 × 1024 bytes, PROPOSAL). */
export const API_RESPONSE_MAX_BYTES = 5 * 1024 * 1024;
/** Redirects followed within a provider's own origins before giving up (PROPOSAL, D45). */
export const API_MAX_REDIRECTS = 3;
/** Sources a user may create: 20 an hour (PROPOSAL, D45), as a token bucket. */
export const API_SOURCE_CREATE_RATE_LIMIT = { burst: 20, perSecond: 20 / 3600 } as const;

/** How long after a source was last fetched it can be refreshed again: 30 s (PROPOSAL). */
export const API_REFRESH_INTERVAL_MS = 30_000;
/**
 * How long a running refresh keeps others out if its server stops before ending it: 5 minutes
 * (PROPOSAL, D48), longer than the fetch and the write can take together.
 */
export const API_REFRESH_CLAIM_MS = 300_000;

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

/**
 * Why a provider request failed, for the stored error and the message shown. `no_rates` is a
 * valid answer without any rates for the currencies and dates asked for (D47).
 */
export const API_FAILURE_CODES = [
  "timeout",
  "too_large",
  "http_error",
  "redirect_refused",
  "invalid_response",
  "network",
  "no_rates",
] as const;
export type ApiFailureCode = (typeof API_FAILURE_CODES)[number];

/**
 * `502 provider_failed`: the provider could not be read; or `422 no_rates`: it answered, with no
 * rates for this request. Nothing was created, and existing data was kept.
 */
export const apiProviderFailedSchema = z.object({
  error: z.enum(["provider_failed", "no_rates"]),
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
  source: apiSourceStatusSchema.extend({
    params: z.unknown(),
    shape: z.enum(["long", "wide"]).nullable(),
    /** Whether the provider's data came from the shared cache rather than a new request. */
    fromCache: z.boolean(),
  }),
});
export type ApiSourceCreated = z.infer<typeof apiSourceCreatedSchema>;

/** `200` from `POST /api/api-sources/:datasetId/refresh`: the dataset and its source. */
export const apiSourceRefreshedSchema = z.object({
  /** False when the provider returned the data already stored: the revision stays as it was. */
  changed: z.boolean(),
  dataset: z.object({ id: z.string(), revision: z.int(), rowCount: z.int() }),
  source: apiSourceStatusSchema,
});

/** A failed refresh: why, and the source as it stands, still with its earlier data. */
export const apiRefreshFailedSchema = apiProviderFailedSchema.extend({
  source: apiSourceStatusSchema,
});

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
/** Display names for the allowlisted variables; the API name is never shown. */
export const OPEN_METEO_LABELS: Record<OpenMeteoVariable, string> = {
  temperature_2m_max: "Max temperature",
  temperature_2m_min: "Min temperature",
  temperature_2m_mean: "Mean temperature",
  apparent_temperature_max: "Max feels-like temperature",
  apparent_temperature_min: "Min feels-like temperature",
  precipitation_sum: "Precipitation",
  rain_sum: "Rain",
  snowfall_sum: "Snowfall",
  precipitation_hours: "Hours of precipitation",
  wind_speed_10m_max: "Max wind speed",
  wind_gusts_10m_max: "Max wind gusts",
  wind_direction_10m_dominant: "Dominant wind direction",
  shortwave_radiation_sum: "Solar radiation",
  sunshine_duration: "Sunshine duration",
  daylight_duration: "Daylight duration",
};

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

// Frankfurter v2 exchange rates (DATA-06, ARCHITECTURE.md section 11.3). The rule that a range
// starts no later than today is added by the server's provider.

/** The ISO 4217 currencies Frankfurter v2 serves (checked December 2026); no metals or crypto. */
export const FRANKFURTER_CURRENCIES: readonly string[] = [
  ..."AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BHD BIF BMD BND BOB BRL BSD".split(" "),
  ..."BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN".split(" "),
  ..."ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD".split(" "),
  ..."IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD".split(" "),
  ..."MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD".split(" "),
  ..."OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP".split(" "),
  ..."SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD".split(" "),
  ..."UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF YER ZAR ZMW ZWG".split(" "),
];
/** Quote currencies in one source (PROPOSAL, AC-DATA-06-1). */
export const FRANKFURTER_MAX_QUOTES = 10;
/** The euro's first day; earlier ranges are not offered (PROPOSAL). */
export const FRANKFURTER_EARLIEST_DATE = "1999-01-01";
/** `long`: a row per date and quote. `wide`: a row per date with a column per quote. */
export const FRANKFURTER_SHAPES = ["long", "wide"] as const;

const currencyCode = z.enum(FRANKFURTER_CURRENCIES, { error: "Choose currencies from the list." });

/** The same calendar day a year later (29 February gives 1 March). */
function oneYearAfter(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCFullYear(day.getUTCFullYear() + 1);
  return day.toISOString().slice(0, 10);
}

/** Frankfurter parameters: a base, the quotes to price it in, a date range, and the table shape. */
export const frankfurterParamsSchema = z
  .strictObject({
    base: currencyCode,
    quotes: z
      .array(currencyCode, { error: "Choose at least one quote currency." })
      .min(1, { error: "Choose at least one quote currency." })
      .max(FRANKFURTER_MAX_QUOTES, {
        error: `Choose at most ${FRANKFURTER_MAX_QUOTES} quote currencies.`,
      })
      .refine((codes) => new Set(codes).size === codes.length, {
        error: "Choose each quote currency once.",
      }),
    from: isoDate.refine((date) => date >= FRANKFURTER_EARLIEST_DATE, {
      error: `Choose a start date on or after ${FRANKFURTER_EARLIEST_DATE}.`,
    }),
    to: isoDate,
    group: z.enum(FRANKFURTER_GROUPS, { error: "Choose weekly or monthly." }).optional(),
    shape: z.enum(FRANKFURTER_SHAPES, { error: "Choose the long or wide shape." }),
  })
  .superRefine((params, ctx) => {
    if (params.quotes.includes(params.base)) {
      ctx.addIssue({
        code: "custom",
        path: ["quotes"],
        message: "Choose quote currencies other than the base.",
      });
    }
    if (params.to < params.from) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Choose an end date on or after the start date.",
      });
    } else if (params.to > oneYearAfter(params.from)) {
      ctx.addIssue({ code: "custom", path: ["to"], message: "Choose a range of at most 1 year." });
    }
  });
export type FrankfurterParams = z.infer<typeof frankfurterParamsSchema>;
