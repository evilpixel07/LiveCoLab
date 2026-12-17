import {
  OPEN_METEO_FORECAST_DAYS_AHEAD,
  OPEN_METEO_RECENT_DAYS,
  openMeteoParamsSchema,
  type OpenMeteoParams,
  type OpenMeteoVariable,
} from "@livecolab/shared";
import { z } from "zod";
import { defineProvider, type Provider, type ProviderColumn } from "./providers.js";

// Open-Meteo daily weather (ARCHITECTURE.md section 11.3, DATA-05). Ranges that start within the
// last 92 days use the forecast endpoint, which also covers up to 14 days ahead; older ranges use
// the historical archive. The response is columnar (`daily.time[]` and one array per variable,
// units in `daily_units`); it is zipped by index into rows of date and values.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Today's date in UTC, `YYYY-MM-DD`. */
export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / DAY_MS;
}

function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10);
}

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

/**
 * The parameters, with the date rules that depend on today: the range ends at most 14 days
 * ahead (the forecast's reach, one day inside Open-Meteo's own limit).
 */
function paramsWithDates(today: () => string): z.ZodType<OpenMeteoParams> {
  return openMeteoParamsSchema.superRefine((params, ctx) => {
    const latest = addDays(today(), OPEN_METEO_FORECAST_DAYS_AHEAD);
    if (params.endDate > latest) {
      ctx.addIssue({
        code: "custom",
        path: ["endDate"],
        message: `Choose an end date on or before ${latest}; forecasts reach ${OPEN_METEO_FORECAST_DAYS_AHEAD} days ahead.`,
      });
    }
  });
}

const responseSchema = z.object({
  daily_units: z.record(z.string(), z.string()),
  daily: z
    .object({ time: z.array(z.iso.date()) })
    .catchall(z.array(z.number().nullable()).or(z.array(z.string()))),
});
type OpenMeteoResponse = z.infer<typeof responseSchema>;

/** Whether a range starting on `startDate` is served by the forecast endpoint. */
export function usesForecast(startDate: string, today: string): boolean {
  return startDate >= addDays(today, -OPEN_METEO_RECENT_DAYS);
}

function coordinate(value: number): string {
  return String(Math.round(value * 100) / 100);
}

export interface OpenMeteoOptions {
  /** Default `https://api.open-meteo.com`. Tests point it at a local mock server. */
  forecastOrigin?: string;
  /** Default `https://archive-api.open-meteo.com`. */
  archiveOrigin?: string;
  /** Default: the UTC date now. */
  today?: () => string;
}

export function openMeteoProvider({
  forecastOrigin = "https://api.open-meteo.com",
  archiveOrigin = "https://archive-api.open-meteo.com",
  today = utcToday,
}: OpenMeteoOptions = {}): Provider {
  return defineProvider<OpenMeteoParams, OpenMeteoResponse>({
    name: "open_meteo",
    origins: [forecastOrigin, archiveOrigin],
    params: paramsWithDates(today),
    // 1 hour (PROPOSAL, ARCHITECTURE.md section 11.3).
    cacheTtlMs: 60 * 60 * 1000,
    url: (params) => {
      const forecast = usesForecast(params.startDate, today());
      const url = new URL(
        forecast ? "/v1/forecast" : "/v1/archive",
        forecast ? forecastOrigin : archiveOrigin,
      );
      url.search = new URLSearchParams({
        latitude: String(params.latitude),
        longitude: String(params.longitude),
        daily: params.daily.join(","),
        timezone: "auto",
        start_date: params.startDate,
        end_date: params.endDate,
      }).toString();
      return url;
    },
    response: responseSchema,
    normalize: (response, params) => {
      const { time } = response.daily;
      const series: (number | null)[][] = [];
      for (const variable of params.daily) {
        const values = response.daily[variable];
        // A requested series that is missing, of another length, or not numbers is not an answer.
        if (values === undefined || values.length !== time.length) return null;
        if (values.some((value) => typeof value === "string")) return null;
        series.push(values as (number | null)[]);
      }
      const columns: ProviderColumn[] = [
        { name: "Date", type: "date" },
        ...params.daily.map((variable): ProviderColumn => {
          const unit = response.daily_units[variable];
          // Open-Meteo sends "" or "undefined" for unitless or unavailable values.
          return unit === undefined || unit === "" || unit === "undefined"
            ? { name: OPEN_METEO_LABELS[variable], type: "number" }
            : { name: OPEN_METEO_LABELS[variable], type: "number", unit };
        }),
      ];
      const rows = time.map((date, index) => [
        date,
        ...series.map((values) => values[index] ?? null),
      ]);
      return { columns, rows };
    },
    defaultName: (params) => {
      const where =
        params.place ?? `${coordinate(params.latitude)}, ${coordinate(params.longitude)}`;
      return `Weather in ${where}, ${params.startDate} to ${params.endDate}`;
    },
  });
}
