import { frankfurterParamsSchema, type FrankfurterParams } from "@livecolab/shared";
import { z } from "zod";
import { defineProvider, utcToday, type Provider, type ProviderTable } from "./providers.js";

// Frankfurter v2 exchange rates (ARCHITECTURE.md section 11.3, DATA-06). The response is a list
// of `{date, base, quote, rate}`, kept as it is (long) or pivoted to one column per quote (wide).
// Weekly and monthly rates are dated by the first day of their week or month, which can fall
// before the requested start.

/**
 * The parameters, with the date rule that depends on today: rates exist only for past days, so a
 * range starts by today. It may end later, so that refreshing the source picks up new days.
 */
function paramsWithDates(today: () => string): z.ZodType<FrankfurterParams> {
  return frankfurterParamsSchema.superRefine((params, ctx) => {
    if (params.from > today()) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "Choose a start date that is not in the future.",
      });
    }
  });
}

const responseSchema = z.array(
  z.object({
    date: z.iso.date(),
    base: z.string(),
    quote: z.string(),
    rate: z.number().positive(),
  }),
);
type FrankfurterResponse = z.infer<typeof responseSchema>;

/** The rates by date, then by quote; null when one is repeated or was not asked for. */
function ratesByDate(
  response: FrankfurterResponse,
  params: FrankfurterParams,
): Map<string, Map<string, number>> | null {
  const quotes = new Set<string>(params.quotes);
  const dates = new Map<string, Map<string, number>>();
  for (const { date, base, quote, rate } of response) {
    const rates = dates.get(date) ?? new Map<string, number>();
    if (base !== params.base || !quotes.has(quote) || rates.has(quote)) return null;
    dates.set(date, rates.set(quote, rate));
  }
  return dates;
}

/**
 * The rates as a long or wide table. Without any rates the answer is `no_rates`; when only some
 * quotes have none, the rest are kept and those are named in `missing` (D47).
 */
function normalize(
  response: FrankfurterResponse,
  params: FrankfurterParams,
): ProviderTable | "no_rates" | null {
  const dates = ratesByDate(response, params);
  if (dates === null) return null;
  if (dates.size === 0) return "no_rates";
  const returned = new Set(response.map(({ quote }) => quote));
  const missing = params.quotes.filter((quote) => !returned.has(quote));
  if (params.shape === "long") {
    return {
      columns: [
        { name: "Date", type: "date" },
        { name: "Base", type: "string" },
        { name: "Quote", type: "string" },
        { name: "Rate", type: "number" },
      ],
      rows: response.map(({ date, base, quote, rate }) => [date, base, quote, rate]),
      missing,
    };
  }
  return {
    columns: [
      { name: "Date", type: "date" },
      ...params.quotes.map((quote) => ({ name: quote, type: "number" as const })),
    ],
    // A quote without a rate on a date leaves an empty cell.
    rows: [...dates].map(([date, rates]) => [
      date,
      ...params.quotes.map((quote) => rates.get(quote) ?? null),
    ]),
    missing,
  };
}

export interface FrankfurterOptions {
  /** Default `https://api.frankfurter.dev`. Tests point it at a local mock server. */
  origin?: string;
  /** Default: the UTC date now. */
  today?: () => string;
}

export function frankfurterProvider({
  origin = "https://api.frankfurter.dev",
  today = utcToday,
}: FrankfurterOptions = {}): Provider {
  return defineProvider<FrankfurterParams, FrankfurterResponse>({
    name: "frankfurter",
    origins: [origin],
    params: paramsWithDates(today),
    // 6 hours (PROPOSAL, ARCHITECTURE.md section 11.3).
    cacheTtlMs: 6 * 60 * 60 * 1000,
    url: (params) => {
      const url = new URL("/v2/rates", origin);
      url.search = new URLSearchParams({
        from: params.from,
        to: params.to,
        base: params.base,
        quotes: params.quotes.join(","),
        ...(params.group === undefined ? {} : { group: params.group }),
      }).toString();
      return url;
    },
    response: responseSchema,
    normalize,
    defaultName: ({ base, from, to, group }) => {
      const rates = `${base} exchange rates`;
      const title =
        group === undefined ? rates : `${group === "week" ? "Weekly" : "Monthly"} ${rates}`;
      return `${title}, ${from} to ${to}`;
    },
    shape: (params) => params.shape,
  });
}
