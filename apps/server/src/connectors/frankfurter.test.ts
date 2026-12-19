import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  FRANKFURTER_CURRENCIES,
  apiProviderFailedSchema,
  apiSourceCreatedSchema,
} from "@livecolab/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { uploadHelpers } from "../test/uploads.js";
import { fetchProviderJson } from "./fetch.js";
import { frankfurterProvider } from "./frankfurter.js";
import { PROVIDERS } from "./registry.js";

// The Frankfurter v2 connector (V-DATA-06-1, V-DATA-06-2): recorded daily, weekly, and monthly
// EUR → USD, GBP responses (2026) served by a local server that records every request. Run with
// LIVE_API=1 to also call the real API.

interface Rate {
  date: string;
  base: string;
  quote: string;
  rate: number;
}
const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Rate[];
const DAILY = fixture("frankfurter-daily.json");
const WEEKLY = fixture("frankfurter-weekly.json");
const MONTHLY = fixture("frankfurter-monthly.json");
const TODAY = "2026-12-17";

const requests: URL[] = [];
/** Set to answer something other than the fixture for the request's `group`. */
let override: unknown;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://mock");
  requests.push(url);
  const group = url.searchParams.get("group");
  const recorded = group === "week" ? WEEKLY : group === "month" ? MONTHLY : DAILY;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(override ?? recorded));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const provider = frankfurterProvider({
  origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  today: () => TODAY,
});

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  apiProviders: { frankfurter: provider },
  apiSourceCreateLimit: { burst: 1000, perSecond: 1000 },
});
const { workspace } = uploadHelpers(app, db);
// Made after the setup file empties the tables.
let owner: { session: string; workspaceId: string };
beforeAll(async () => {
  owner = await workspace("rates");
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  requests.length = 0;
  override = undefined;
  await db.apiCache.deleteMany({ where: { provider: "frankfurter" } });
});

const LONG = {
  base: "EUR",
  quotes: ["USD", "GBP"],
  from: "2026-11-02",
  to: "2026-11-08",
  shape: "long",
};
const WIDE = { ...LONG, shape: "wide" };

function create(params: unknown) {
  return injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${owner.workspaceId}/api-sources`,
    payload: { provider: "frankfurter", params },
    cookies: { [SESSION_COOKIE]: owner.session },
  });
}

/** Creates a source and reads its dataset back: the answer, and the stored cells in column order. */
async function createTable(params: unknown) {
  const response = await create(params);
  expect(response.statusCode, response.body).toBe(201);
  const created = apiSourceCreatedSchema.parse(response.json());
  const { id, columns } = created.dataset;
  const stored = await db.datasetRow.findMany({
    where: { datasetId: id },
    orderBy: { position: "asc" },
    select: { data: true },
  });
  const cells = stored.map(({ data }) =>
    columns.map((column) => (data as Record<string, unknown>)[column.id]),
  );
  return { ...created, cells };
}

const rateOf = (rates: Rate[], date: string, quote: string) =>
  rates.find((rate) => rate.date === date && rate.quote === quote)?.rate;

describe("creating an exchange-rate dataset", () => {
  it("keeps one row per date and quote in the long shape", async () => {
    const { dataset, source, cells } = await createTable(LONG);
    expect(dataset.name).toBe("EUR exchange rates, 2026-11-02 to 2026-11-08");
    expect(dataset.columns.map(({ name, type }) => [name, type])).toEqual([
      ["Date", "date"],
      ["Base", "string"],
      ["Quote", "string"],
      ["Rate", "number"],
    ]);
    expect(cells).toHaveLength(14);
    expect(cells).toEqual(DAILY.map(({ date, base, quote, rate }) => [date, base, quote, rate]));
    expect(source).toMatchObject({ provider: "frankfurter", shape: "long", fromCache: false });

    // One request with the validated parameters only; the shape is ours, not Frankfurter's.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.pathname).toBe("/v2/rates");
    expect(Object.fromEntries(requests[0]?.searchParams ?? [])).toEqual({
      from: "2026-11-02",
      to: "2026-11-08",
      base: "EUR",
      quotes: "USD,GBP",
    });
  });

  it("pivots to one column per quote, in the requested order, in the wide shape", async () => {
    const { dataset, source, cells } = await createTable(WIDE);
    expect(dataset.columns.map(({ name, type }) => [name, type])).toEqual([
      ["Date", "date"],
      ["USD", "number"],
      ["GBP", "number"],
    ]);
    const days = [2, 3, 4, 5, 6, 7, 8].map((day) => `2026-11-0${day}`);
    expect(cells).toEqual(
      days.map((day) => [day, rateOf(DAILY, day, "USD"), rateOf(DAILY, day, "GBP")]),
    );
    expect(cells[0]).toEqual(["2026-11-02", 1.1186, 0.83454]);
    expect(source.shape).toBe("wide");
    const stored = await db.apiSource.findUniqueOrThrow({ where: { datasetId: dataset.id } });
    expect(stored).toMatchObject({ provider: "frankfurter", shape: "wide", params: WIDE });
  });

  it("passes weekly and monthly grouping through, dated by the period's first day", async () => {
    const monthly = { ...WIDE, from: "2026-01-15", to: "2026-04-15", group: "month" };
    const months = await createTable(monthly);
    expect(requests.at(-1)?.searchParams.get("group")).toBe("month");
    expect(months.dataset.name).toBe("Monthly EUR exchange rates, 2026-01-15 to 2026-04-15");
    expect(months.cells.map(([date]) => date)).toEqual([
      "2026-01-01",
      "2026-02-01",
      "2026-03-01",
      "2026-04-01",
    ]);

    const weeks = await createTable({
      ...LONG,
      from: "2026-11-04",
      to: "2026-11-20",
      group: "week",
    });
    expect(requests.at(-1)?.searchParams.get("group")).toBe("week");
    expect(weeks.dataset.name).toBe("Weekly EUR exchange rates, 2026-11-04 to 2026-11-20");
    expect(weeks.cells).toEqual(
      WEEKLY.map(({ date, base, quote, rate }) => [date, base, quote, rate]),
    );
  });

  it("leaves an empty cell where a quote has no rate on a date", async () => {
    override = DAILY.filter(({ date, quote }) => date !== "2026-11-04" || quote !== "GBP");
    const { cells } = await createTable(WIDE);
    expect(cells).toHaveLength(7);
    expect(cells[2]).toEqual(["2026-11-04", 1.1224, null]);
  });

  it("refuses answers that do not match the request, and caches none of them", async () => {
    const [first] = DAILY;
    const bad: unknown[] = [
      { status: 422, message: "invalid currency: ZZZ" },
      [{ ...first, date: "yesterday" }],
      [{ ...first, rate: "0.83" }],
      [{ ...first, rate: 0 }],
      [{ ...first, base: "USD" }],
      [{ ...first, quote: "JPY" }],
      [first, first],
    ];
    for (const body of bad) {
      override = body;
      for (const params of [LONG, WIDE]) {
        const response = await create(params);
        expect(response.statusCode, JSON.stringify(body)).toBe(502);
        expect(response.json()).toMatchObject({ code: "invalid_response" });
      }
    }
    expect(await db.apiCache.count({ where: { provider: "frankfurter" } })).toBe(0);
  });

  it("answers no_rates, its own outcome, when there are no rates at all, and creates nothing", async () => {
    override = [];
    const before = await db.dataset.count({ where: { workspaceId: owner.workspaceId } });
    for (const params of [LONG, WIDE]) {
      const response = await create(params);
      expect(response.statusCode).toBe(422);
      expect(apiProviderFailedSchema.parse(response.json())).toEqual({
        error: "no_rates",
        code: "no_rates",
        message: "The provider has no rates for these currencies and dates.",
      });
    }
    expect(await db.dataset.count({ where: { workspaceId: owner.workspaceId } })).toBe(before);
    // Not cached: rates published later are found by the next request.
    expect(await db.apiCache.count({ where: { provider: "frankfurter" } })).toBe(0);
    override = undefined;
    expect((await createTable(LONG)).source.fromCache).toBe(false);
  });

  it("keeps the rates there are and names the currencies without any", async () => {
    const quotes = ["XCG", "USD", "ZWG", "GBP"];
    const long = await createTable({ ...LONG, quotes });
    expect(long.cells).toHaveLength(14);
    expect(long.source.missing).toEqual(["XCG", "ZWG"]);
    const wide = await createTable({ ...WIDE, quotes });
    expect(wide.source.missing).toEqual(["XCG", "ZWG"]);
    expect(wide.cells[0]).toEqual(["2026-11-02", null, 1.1186, null, 0.83454]);
    const stored = await db.apiSource.findUniqueOrThrow({ where: { datasetId: wide.dataset.id } });
    expect(stored.missing).toEqual(["XCG", "ZWG"]);
    expect((await createTable(WIDE)).source.missing).toEqual([]);
  });

  it("reports the latest date returned, not the end date asked for", async () => {
    const daily = await createTable({ ...LONG, to: "2027-06-30" });
    expect(daily.source).toMatchObject({ latestDate: "2026-11-08", group: null });
    const monthly = { ...WIDE, from: "2026-01-15", to: "2026-04-15", group: "month" };
    expect((await createTable(monthly)).source).toMatchObject({
      latestDate: "2026-04-01",
      group: "month",
    });
  });

  it("serves the same request from the cache for 6 hours", async () => {
    await createTable(LONG);
    expect((await createTable(LONG)).source.fromCache).toBe(true);
    expect(requests).toHaveLength(1);
    const entry = await db.apiCache.findFirstOrThrow({ where: { provider: "frankfurter" } });
    expect(entry.expiresAt.getTime() - entry.fetchedAt.getTime()).toBe(6 * 60 * 60 * 1000);
  });
});

describe("refused parameters", () => {
  it("gives field errors and makes no request", async () => {
    const eleven = FRANKFURTER_CURRENCIES.filter((code) => code !== "EUR").slice(0, 11);
    const unlisted = "Choose currencies from the list.";
    const cases: [object, string, string][] = [
      [{ base: "XXX" }, "params.base", unlisted],
      [{ base: "eur" }, "params.base", unlisted],
      [{ quotes: ["USD", "XXX"] }, "params.quotes.1", unlisted],
      [{ quotes: ["BTC"] }, "params.quotes.0", unlisted],
      [{ quotes: ["USD&group=month"] }, "params.quotes.0", unlisted],
      [{ quotes: eleven }, "params.quotes", "Choose at most 10 quote currencies."],
      [{ quotes: [] }, "params.quotes", "Choose at least one quote currency."],
      [{ quotes: ["USD", "USD"] }, "params.quotes", "Choose each quote currency once."],
      [{ quotes: ["USD", "EUR"] }, "params.quotes", "Choose quote currencies other than the base."],
      // 13 months, then one day over a year.
      [{ from: "2025-11-01", to: "2026-12-01" }, "params.to", "Choose a range of at most 1 year."],
      [{ from: "2025-11-01", to: "2026-11-02" }, "params.to", "Choose a range of at most 1 year."],
      [{ to: "2026-11-01" }, "params.to", "Choose an end date on or after the start date."],
      [
        { from: "2026-12-18", to: "2026-12-20" },
        "params.from",
        "Choose a start date that is not in the future.",
      ],
      [
        { from: "1998-12-31", to: "1999-01-05" },
        "params.from",
        "Choose a start date on or after 1999-01-01.",
      ],
      [{ from: "2026-02-30" }, "params.from", "Use a date such as 2026-12-01."],
      [{ group: "year" }, "params.group", "Choose weekly or monthly."],
      [{ shape: "tall" }, "params.shape", "Choose the long or wide shape."],
      [{ shape: undefined }, "params.shape", "Choose the long or wide shape."],
      [{ url: "https://example.com/v2/rates" }, "params", "Unexpected fields: url."],
    ];
    for (const [change, field, message] of cases) {
      const response = await create({ ...LONG, ...change });
      expect(response.statusCode, JSON.stringify(change)).toBe(400);
      const { fields } = response.json<{ fields: Record<string, string> }>();
      expect(fields[field], JSON.stringify({ change, fields })).toBe(message);
    }
    expect(requests).toEqual([]);
  });

  it("accepts the edges: 10 quotes, exactly a year, and an end date still to come", () => {
    const ten = FRANKFURTER_CURRENCIES.filter((code) => code !== "EUR").slice(0, 10);
    for (const edge of [
      { quotes: ten },
      { from: "2025-11-02", to: "2026-11-02" },
      { from: "2024-02-29", to: "2025-03-01" },
      { from: TODAY, to: "2027-12-17" },
      { from: "1999-01-01", to: "1999-01-01" },
    ]) {
      expect(provider.parseParams({ ...LONG, ...edge }).success, JSON.stringify(edge)).toBe(true);
    }
  });
});

it("is registered on Frankfurter's origin only", () => {
  const registered = PROVIDERS.frankfurter;
  expect(registered?.origins).toEqual(["https://api.frankfurter.dev"]);
  expect(registered?.url(LONG).href).toBe(
    "https://api.frankfurter.dev/v2/rates?from=2026-11-02&to=2026-11-08&base=EUR&quotes=USD%2CGBP",
  );
});

// Opt-in: LIVE_API=1 calls the real API once for each shape, and once for every listed currency.
describe.skipIf(process.env.LIVE_API !== "1")("live Frankfurter", () => {
  const live = frankfurterProvider();
  const daysAgo = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

  it("answers both shapes", async () => {
    for (const params of [
      { ...LONG, from: daysAgo(7), to: daysAgo(1) },
      { ...WIDE, from: daysAgo(90), to: daysAgo(1), group: "month" },
    ]) {
      const parsed = live.parseParams(params);
      expect(parsed.success).toBe(true);
      const fetched = await fetchProviderJson(live.url(parsed.data), live.origins);
      expect(fetched.ok, JSON.stringify(fetched)).toBe(true);
      if (!fetched.ok) continue;
      const response = live.parseResponse(fetched.body);
      expect(response.success).toBe(true);
      const table = live.normalize(response.data, parsed.data);
      if (table === null || table === "no_rates") throw new Error("no table");
      expect(table.missing).toEqual([]);
      expect(table.columns.map((column) => column.name)).toEqual(
        params.shape === "long" ? ["Date", "Base", "Quote", "Rate"] : ["Date", "USD", "GBP"],
      );
      expect(table.rows.length).toBeGreaterThanOrEqual(3);
    }
  }, 30_000);

  it("serves every listed currency", async () => {
    const url = new URL("https://api.frankfurter.dev/v2/currencies");
    const fetched = await fetchProviderJson(url, live.origins);
    expect(fetched.ok, JSON.stringify(fetched)).toBe(true);
    if (!fetched.ok) return;
    const served = new Set(
      (fetched.body as { iso_code: string }[]).map((currency) => currency.iso_code),
    );
    expect(FRANKFURTER_CURRENCIES.filter((code) => !served.has(code))).toEqual([]);
  }, 30_000);
});
