import type { ApiSourceStatus } from "@livecolab/shared";

// What the app says about a public API source: pure text, shared by the connection form, the
// dataset view, and the chart editor.

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });

/** A `YYYY-MM-DD` date in the reader's format, without shifting it to their time zone. */
export function formatDay(date: string): string {
  return dateFormat.format(new Date(`${date}T00:00:00Z`));
}

/** The last date the provider returned values for, or null when it is not known. */
export function latestDateText({ provider, group, latestDate }: ApiSourceStatus): string | null {
  if (latestDate === null) return null;
  const day = formatDay(latestDate);
  if (group !== null) return `Latest ${group} returned starts ${day}`;
  return provider === "frankfurter"
    ? `Latest rate returned: ${day}`
    : `Latest day returned: ${day}`;
}

/** "A", "A and B", "A, B, and C". */
function listText(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1) ?? ""}`;
}

/** Names the requested currencies without rates; the others are kept (D47). */
export function missingText(missing: readonly string[]): string {
  return `No rates were returned for ${listText(missing)} in these dates. The other currencies are shown.`;
}

/** Why a weekly or monthly table can start before the start date (D47). */
export const PERIOD_DATES_NOTE =
  "Each rate is dated by the first day of its week (Monday) or month, so the first date can be before the start date you chose.";

/** A currency with its name, such as "EUR (Euro)". */
export function currencyLabel(code: string): string {
  let name: string | undefined;
  try {
    name = new Intl.DisplayNames(undefined, { type: "currency" }).of(code);
  } catch {
    name = undefined;
  }
  return name === undefined || name === code ? code : `${code} (${name})`;
}

/** Cities offered instead of typing coordinates (AC-DATA-05-1). */
export const CITIES = [
  { name: "Cairo", latitude: 30.04, longitude: 31.24 },
  { name: "Delhi", latitude: 28.61, longitude: 77.21 },
  { name: "London", latitude: 51.51, longitude: -0.13 },
  { name: "Mexico City", latitude: 19.43, longitude: -99.13 },
  { name: "Mumbai", latitude: 19.08, longitude: 72.88 },
  { name: "Nairobi", latitude: -1.29, longitude: 36.82 },
  { name: "New York", latitude: 40.71, longitude: -74.01 },
  { name: "Paris", latitude: 48.85, longitude: 2.35 },
  { name: "São Paulo", latitude: -23.55, longitude: -46.63 },
  { name: "Singapore", latitude: 1.35, longitude: 103.82 },
  { name: "Sydney", latitude: -33.87, longitude: 151.21 },
  { name: "Tokyo", latitude: 35.68, longitude: 139.69 },
] as const;
