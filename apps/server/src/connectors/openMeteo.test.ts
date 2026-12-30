import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { apiSourceCreatedSchema, type OpenMeteoParams } from "@livecolab/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { uploadHelpers } from "../test/uploads.js";
import { fetchProviderJson } from "./fetch.js";
import { openMeteoProvider, usesForecast } from "./openMeteo.js";

// The Open-Meteo connector (V-DATA-05-1, V-DATA-05-2): recorded forecast and archive responses
// (London, December 2026 and January 2025) served by two local servers standing in for the two
// endpoints, which record every request. Run with LIVE_API=1 to also call the real API once.

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as {
    daily_units: Record<string, string>;
    daily: Record<string, unknown[]>;
  };
const FORECAST = fixture("open-meteo-forecast.json");
const ARCHIVE = fixture("open-meteo-archive.json");
const TODAY = "2026-12-17";

const requests: URL[] = [];
let archiveBody: unknown = ARCHIVE;

function mockServer(body: () => unknown): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "mock"}`);
    requests.push(url);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body()));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
const origin = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const forecastServer = await mockServer(() => FORECAST);
const archiveServer = await mockServer(() => archiveBody);
const provider = openMeteoProvider({
  forecastOrigin: origin(forecastServer),
  archiveOrigin: origin(archiveServer),
  today: () => TODAY,
});

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  apiProviders: { open_meteo: provider },
  apiSourceCreateLimit: { burst: 1000, perSecond: 1000 },
});
const { workspace } = uploadHelpers(app, db);
// Made after the setup file empties the tables.
let owner: { session: string; workspaceId: string };
beforeAll(async () => {
  owner = await workspace("weather");
});

afterAll(async () => {
  await app.close();
  await db.$disconnect();
  await new Promise((resolve) => forecastServer.close(resolve));
  await new Promise((resolve) => archiveServer.close(resolve));
});

beforeEach(async () => {
  requests.length = 0;
  archiveBody = ARCHIVE;
  await db.apiCache.deleteMany({ where: { provider: "open_meteo" } });
});

const VARIABLES = ["temperature_2m_max", "temperature_2m_min", "precipitation_sum"] as const;
const FORECAST_PARAMS = {
  latitude: 51.51,
  longitude: -0.13,
  startDate: "2026-12-14",
  endDate: "2026-12-20",
  daily: [...VARIABLES],
};
const ARCHIVE_PARAMS = { ...FORECAST_PARAMS, startDate: "2025-01-01", endDate: "2025-01-07" };

function create(params: unknown, name?: string) {
  return injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${owner.workspaceId}/api-sources`,
    payload: { provider: "open_meteo", params, ...(name === undefined ? {} : { name }) },
    cookies: { [SESSION_COOKIE]: owner.session },
  });
}

async function storedRows(datasetId: string) {
  const rows = await db.datasetRow.findMany({
    where: { datasetId },
    orderBy: { position: "asc" },
    select: { data: true },
  });
  return rows.map((row) => row.data as Record<string, unknown>);
}

describe("creating a weather dataset", () => {
  it("zips a forecast into dated rows with units in the column metadata", async () => {
    const response = await create({ ...FORECAST_PARAMS, place: "London" });
    expect(response.statusCode, response.body).toBe(201);
    const { dataset, source } = apiSourceCreatedSchema.parse(response.json());
    expect(dataset.name).toBe("Weather in London, 2026-12-14 to 2026-12-20");
    expect(dataset.rowCount).toBe(7);
    expect(dataset.columns.map(({ name, type, unit }) => ({ name, type, unit }))).toEqual([
      { name: "Date", type: "date", unit: undefined },
      { name: "Max temperature", type: "number", unit: "°C" },
      { name: "Min temperature", type: "number", unit: "°C" },
      { name: "Precipitation", type: "number", unit: "mm" },
    ]);
    expect(source).toMatchObject({ provider: "open_meteo", shape: null, fromCache: false });

    // One request, to the forecast endpoint, with the validated parameters only.
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.origin).toBe(origin(forecastServer));
    expect(request?.pathname).toBe("/v1/forecast");
    expect(Object.fromEntries(request?.searchParams ?? [])).toEqual({
      latitude: "51.51",
      longitude: "-0.13",
      daily: "temperature_2m_max,temperature_2m_min,precipitation_sum",
      timezone: "auto",
      start_date: "2026-12-14",
      end_date: "2026-12-20",
    });

    const [date, max, min, rain] = dataset.columns.map((column) => column.id);
    const rows = await storedRows(dataset.id);
    expect(rows).toEqual(
      (FORECAST.daily.time ?? []).map((day, index) => ({
        [date ?? ""]: day,
        [max ?? ""]: FORECAST.daily.temperature_2m_max?.[index],
        [min ?? ""]: FORECAST.daily.temperature_2m_min?.[index],
        [rain ?? ""]: FORECAST.daily.precipitation_sum?.[index],
      })),
    );
  });

  it("uses the archive for older ranges and names the dataset by coordinates", async () => {
    const response = await create(ARCHIVE_PARAMS);
    expect(response.statusCode, response.body).toBe(201);
    const { dataset } = apiSourceCreatedSchema.parse(response.json());
    expect(dataset.name).toBe("Weather in 51.51, -0.13, 2025-01-01 to 2025-01-07");
    expect(requests.map((url) => `${url.origin}${url.pathname}`)).toEqual([
      `${origin(archiveServer)}/v1/archive`,
    ]);
    const rows = await storedRows(dataset.id);
    expect(rows.map((row) => row[dataset.columns[0]?.id ?? ""])).toEqual(ARCHIVE.daily.time);
  });

  it("keeps missing values as empty cells", async () => {
    const withGaps = structuredClone(ARCHIVE);
    (withGaps.daily.temperature_2m_max as (number | null)[])[2] = null;
    (withGaps.daily.precipitation_sum as (number | null)[])[6] = null;
    archiveBody = withGaps;
    const response = await create(ARCHIVE_PARAMS);
    expect(response.statusCode, response.body).toBe(201);
    const { dataset } = apiSourceCreatedSchema.parse(response.json());
    const [, max, , rain] = dataset.columns.map((column) => column.id);
    const rows = await storedRows(dataset.id);
    expect(rows[2]?.[max ?? ""]).toBeNull();
    expect(rows[6]?.[rain ?? ""]).toBeNull();
    expect(rows[1]?.[max ?? ""]).toBe(ARCHIVE.daily.temperature_2m_max?.[1]);
  });

  it("refuses a response missing a requested series, or with series of other lengths", async () => {
    const missing = structuredClone(ARCHIVE);
    delete missing.daily.precipitation_sum;
    const short = structuredClone(ARCHIVE);
    short.daily.temperature_2m_min = short.daily.temperature_2m_min?.slice(1) ?? [];
    const text = structuredClone(ARCHIVE);
    text.daily.time = ["yesterday", ...(text.daily.time?.slice(1) ?? [])];
    for (const body of [missing, short, text, { error: true, reason: "x" }]) {
      archiveBody = body;
      const response = await create(ARCHIVE_PARAMS);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ code: "invalid_response" });
    }
    expect(await db.apiCache.count({ where: { provider: "open_meteo" } })).toBe(0);
  });

  it("serves the same request from the cache within the hour", async () => {
    expect((await create(FORECAST_PARAMS)).statusCode).toBe(201);
    const again = await create({ ...FORECAST_PARAMS, daily: [...VARIABLES] });
    expect(apiSourceCreatedSchema.parse(again.json()).source.fromCache).toBe(true);
    expect(requests).toHaveLength(1);
    const entry = await db.apiCache.findFirstOrThrow({ where: { provider: "open_meteo" } });
    expect(entry.expiresAt.getTime() - entry.fetchedAt.getTime()).toBe(60 * 60 * 1000);
  });
});

describe("refused parameters", () => {
  it("gives field errors and makes no request", async () => {
    const cases: [object, string, string][] = [
      [{ latitude: 91 }, "params.latitude", "Latitude must be between −90 and 90."],
      [{ latitude: -90.5 }, "params.latitude", "Latitude must be between −90 and 90."],
      [{ longitude: 180.01 }, "params.longitude", "Longitude must be between −180 and 180."],
      [{ latitude: "51.5" }, "params.latitude", "Enter a latitude."],
      [
        { startDate: "2026-09-01", endDate: "2026-12-02" },
        "params.endDate",
        "Choose at most 92 days.",
      ],
      [
        { startDate: "2026-12-20", endDate: "2026-12-14" },
        "params.endDate",
        "Choose an end date on or after the start date.",
      ],
      [
        { startDate: "2026-12-20", endDate: "2027-01-01" },
        "params.endDate",
        "Choose an end date on or before 2026-12-31; forecasts reach 14 days ahead.",
      ],
      [
        { startDate: "1939-12-25", endDate: "1940-01-05" },
        "params.startDate",
        "Weather data starts on 1940-01-01.",
      ],
      [{ startDate: "2026-02-30" }, "params.startDate", "Use a date such as 2026-12-01."],
      [
        { daily: ["temperature_2m_max", "uv_index_max"] },
        "params.daily.1",
        "Choose variables from the list.",
      ],
      [{ daily: ["hourly=temperature_2m"] }, "params.daily.0", "Choose variables from the list."],
      [{ daily: [] }, "params.daily", "Choose at least one variable."],
      [{ daily: ["rain_sum", "rain_sum"] }, "params.daily", "Choose each variable once."],
      [{ place: "x".repeat(61) }, "params.place", "Use at most 60 characters."],
      [{ timezone: "UTC" }, "params", "Unexpected fields: timezone."],
      [{ url: "https://example.com/v1/forecast" }, "params", "Unexpected fields: url."],
    ];
    for (const [change, field, message] of cases) {
      const response = await create({ ...FORECAST_PARAMS, ...change });
      expect(response.statusCode, JSON.stringify(change)).toBe(400);
      const { fields } = response.json<{ fields: Record<string, string> }>();
      expect(fields[field], JSON.stringify({ change, fields })).toBe(message);
    }
    expect(requests).toEqual([]);
  });

  it("accepts the edges: 92 days, ±90/±180, and 14 days ahead", async () => {
    const edges = [
      { latitude: 90, longitude: 180, startDate: "2026-12-01", endDate: "2026-12-31" },
      { latitude: -90, longitude: -180, startDate: "2026-01-01", endDate: "2026-04-02" },
    ];
    for (const edge of edges) {
      const parsed = provider.parseParams({ ...FORECAST_PARAMS, ...edge });
      expect(parsed.success, JSON.stringify(edge)).toBe(true);
    }
  });
});

describe("choosing the endpoint", () => {
  it("uses the forecast only for ranges that end after today", () => {
    expect(usesForecast("2026-12-18", TODAY)).toBe(true);
    expect(usesForecast(TODAY, TODAY)).toBe(false);
    const url = (params: Partial<OpenMeteoParams>) =>
      provider.url({ ...FORECAST_PARAMS, ...params }).pathname;
    expect(url({ startDate: "2026-12-20", endDate: "2026-12-31" })).toBe("/v1/forecast");
    // The longest range that ends ahead starts well inside the forecast's reach of 92 days back.
    expect(url({ startDate: "2026-09-18", endDate: "2026-12-18" })).toBe("/v1/forecast");
    expect(url({ startDate: "2026-11-17", endDate: TODAY })).toBe("/v1/archive");
    expect(url({ startDate: "2026-09-01", endDate: "2026-09-30" })).toBe("/v1/archive");
  });

  it("calls only Open-Meteo's two origins by default", () => {
    const real = openMeteoProvider({ today: () => TODAY });
    expect(real.origins).toEqual([
      "https://api.open-meteo.com",
      "https://archive-api.open-meteo.com",
    ]);
    expect(real.url(FORECAST_PARAMS).origin).toBe("https://api.open-meteo.com");
    expect(real.url(ARCHIVE_PARAMS).origin).toBe("https://archive-api.open-meteo.com");
  });
});

// Opt-in: LIVE_API=1 calls the real forecast and archive endpoints once each.
describe.skipIf(process.env.LIVE_API !== "1")("live Open-Meteo", () => {
  it("answers the forecast and the archive in the expected shape", async () => {
    const live = openMeteoProvider();
    const today = new Date().toISOString().slice(0, 10);
    const daysAgo = (days: number) =>
      new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    for (const params of [
      { ...FORECAST_PARAMS, startDate: daysAgo(3), endDate: daysAgo(-3) },
      { ...FORECAST_PARAMS, startDate: daysAgo(30), endDate: today },
      { ...FORECAST_PARAMS, startDate: "2025-01-01", endDate: "2025-01-07" },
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
      expect(table.columns.map((column) => column.unit)).toEqual([undefined, "°C", "°C", "mm"]);
      expect(table.rows.length).toBeGreaterThanOrEqual(4);
    }
  }, 30_000);
});
