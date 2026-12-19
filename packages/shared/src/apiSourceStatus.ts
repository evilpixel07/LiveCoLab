import { z } from "zod";

// How an API dataset's data was last fetched (PRD DATA-07, D47). Kept apart from `apiSources.ts`
// so that chart snapshots (`realtime.ts`) can carry it without a module cycle.

/** The providers a dataset can be fetched from. */
export const API_PROVIDERS = ["open_meteo", "frankfurter"] as const;
export type ApiProviderName = (typeof API_PROVIDERS)[number];

/** Frankfurter's grouping: one rate per week or month instead of per day. */
export const FRANKFURTER_GROUPS = ["week", "month"] as const;

/** Where an API dataset comes from and how fresh it is, for everyone who can read it. */
export const apiSourceStatusSchema = z.object({
  provider: z.enum(API_PROVIDERS),
  /** Weekly or monthly rates, dated by the first day of their period; null for daily data. */
  group: z.enum(FRANKFURTER_GROUPS).nullable(),
  /** When the provider last answered, with new data or the same: the last successful refresh. */
  lastSuccessAt: z.string().nullable(),
  /** Why the latest refresh failed, in words; null when it succeeded. */
  lastError: z.string().nullable(),
  /** The last date the data has values for, `YYYY-MM-DD`: how current the data itself is. */
  latestDate: z.string().nullable(),
  /** Requested currencies the provider returned no rates for. */
  missing: z.array(z.string()),
});
export type ApiSourceStatus = z.infer<typeof apiSourceStatusSchema>;
