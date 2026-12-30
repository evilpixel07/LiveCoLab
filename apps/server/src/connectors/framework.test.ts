import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { apiProviderFailedSchema, apiSourceCreatedSchema } from "@livecolab/shared";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { uploadHelpers } from "../test/uploads.js";
import { fetchProviderJson, type FetchLimits } from "./fetch.js";
import { paramsHash } from "./load.js";
import { defineProvider, type ProviderRegistry } from "./providers.js";

// The API connector framework (V-DATA-07-3, V-SEC-10-1, AC-DATA-07-2 limits): a provider from a
// fixed registry with Zod-checked parameters, called only on its allowlisted origin with a time
// budget, a size cap, and same-origin redirects only; validated responses cached so an identical
// request makes no outbound call; and no way for a user to send a URL. A local HTTP server plays
// the provider and counts every request it receives.

const hits: string[] = [];
const hang: (() => void)[] = [];

function send(res: ServerResponse, status: number, body: string, headers: object = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(body);
}

const SERIES = (count: number) =>
  JSON.stringify({
    series: Array.from({ length: count }, (_, i) => ({
      day: `2024-01-${String(i + 1).padStart(2, "0")}`,
      value: i + 0.5,
    })),
  });

const mock = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://mock");
  hits.push(`${req.headers.host ?? ""}${url.pathname}${url.search}`);
  switch (url.pathname) {
    case "/ok":
      return send(res, 200, SERIES(Number(url.searchParams.get("days") ?? "3")));
    case "/slow":
      return void setTimeout(() => send(res, 200, SERIES(1)), 600);
    case "/stall": {
      // Headers and part of the body, then nothing: the time budget covers the body too.
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"series":[');
      hang.push(() => res.end("]}"));
      return;
    }
    case "/big":
      return send(res, 200, JSON.stringify({ series: [], pad: "x".repeat(5000) }));
    case "/big-chunked": {
      res.writeHead(200, { "content-type": "application/json" });
      for (let i = 0; i < 10; i += 1) res.write(" ".repeat(1000));
      res.end(SERIES(1));
      return;
    }
    case "/redirect-same":
      return send(res, 302, "", { location: "/ok?days=2" });
    case "/redirect-loop":
      return send(res, 302, "", { location: "/redirect-loop" });
    case "/redirect-other":
      // Same machine, other origin: refused without being requested.
      return send(res, 302, "", { location: `http://localhost:${port()}/ok` });
    case "/bad-shape":
      return send(res, 200, JSON.stringify({ series: "nope" }));
    case "/not-json":
      return send(res, 200, "hello");
    case "/error":
      return send(res, 500, JSON.stringify({ error: "down" }));
    case "/limited":
      return send(res, 429, "{}");
    case "/bad-cell":
      return send(res, 200, JSON.stringify({ series: [{ day: "not a date", value: 1 }] }));
    default:
      return send(res, 404, "{}");
  }
});
await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve));
const port = () => (mock.address() as AddressInfo).port;
const ORIGIN = `http://127.0.0.1:${port()}`;

const ROUTES = [
  "ok",
  "slow",
  "stall",
  "big",
  "big-chunked",
  "redirect-same",
  "redirect-loop",
  "redirect-other",
  "bad-shape",
  "not-json",
  "error",
  "limited",
  "bad-cell",
] as const;

/** A provider on the mock server, registered under a real provider name. */
const testProvider = defineProvider({
  name: "frankfurter",
  origins: [ORIGIN],
  params: z.strictObject({ route: z.enum(ROUTES), days: z.int().min(1).max(31).default(3) }),
  cacheTtlMs: 60_000,
  url: ({ route, days }) => new URL(`/${route}?days=${days}`, ORIGIN),
  response: z.object({
    series: z.array(z.object({ day: z.string(), value: z.number() })),
  }),
  normalize: (response) => ({
    columns: [
      { name: "Day", type: "date" },
      { name: "Value", type: "number", unit: "EUR" },
    ],
    rows: response.series.map((point) => [point.day, point.value]),
  }),
  defaultName: ({ route }) => `Mock ${route}`,
});
const providers: ProviderRegistry = { frankfurter: testProvider };
const limits: FetchLimits = { timeoutMs: 300, maxBytes: 4096, maxRedirects: 2 };

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  apiProviders: providers,
  apiFetchLimits: limits,
  apiSourceCreateLimit: { burst: 1000, perSecond: 1000 },
});
const { register, workspace } = uploadHelpers(app, db);

afterAll(async () => {
  for (const release of hang) release();
  await app.close();
  await db.$disconnect();
  await new Promise<void>((resolve) => mock.close(() => resolve()));
});

beforeEach(async () => {
  hits.length = 0;
  // Every test starts without cached responses.
  await db.apiCache.deleteMany({});
});

function create(session: string | null, workspaceId: string, body: object) {
  return injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/api-sources`,
    payload: body,
    ...(session === null ? {} : { cookies: { [SESSION_COOKIE]: session } }),
  });
}

async function datasetCount(workspaceId: string) {
  return db.dataset.count({ where: { workspaceId } });
}

describe("creating a source", () => {
  it("creates a read-only dataset with units, rows, a snapshot, and its source", async () => {
    const owner = await workspace("api");
    const response = await create(owner.session, owner.workspaceId, {
      provider: "frankfurter",
      params: { route: "ok", days: 3 },
    });
    expect(response.statusCode, response.body).toBe(201);
    const { dataset, source } = apiSourceCreatedSchema.parse(response.json());
    expect(dataset).toMatchObject({ name: "Mock ok", revision: 1, rowCount: 3 });
    expect(dataset.columns.map(({ name, type, unit }) => ({ name, type, unit }))).toEqual([
      { name: "Day", type: "date", unit: undefined },
      { name: "Value", type: "number", unit: "EUR" },
    ]);
    expect(source).toMatchObject({
      provider: "frankfurter",
      params: { route: "ok", days: 3 },
      shape: null,
      fromCache: false,
    });
    expect(response.body).not.toContain("ncrypted");
    expect(hits).toEqual([`127.0.0.1:${port()}/ok?days=3`]);

    const stored = await db.dataset.findUniqueOrThrow({
      where: { id: dataset.id },
      include: { apiSource: true, snapshots: true, rows: { orderBy: { position: "asc" } } },
    });
    expect(stored).toMatchObject({ sourceType: "frankfurter", readOnly: true, rowCount: 3 });
    expect(stored.snapshots.map((s) => [s.revision, s.reason, s.rowCount])).toEqual([
      [1, "created", 3],
    ]);
    const [day, value] = dataset.columns;
    expect(stored.rows.map((row) => row.data)).toEqual([
      { [day?.id ?? ""]: "2024-01-01", [value?.id ?? ""]: 0.5 },
      { [day?.id ?? ""]: "2024-01-02", [value?.id ?? ""]: 1.5 },
      { [day?.id ?? ""]: "2024-01-03", [value?.id ?? ""]: 2.5 },
    ]);
    expect(stored.apiSource).toMatchObject({
      provider: "frankfurter",
      params: { route: "ok", days: 3 },
      shape: null,
      lastError: null,
      encryptedCredential: null,
    });
    expect(stored.apiSource?.lastSuccessAt?.toISOString()).toBe(source.lastSuccessAt);

    // The units reach every reader of the dataset's columns.
    const read = await injectWithCsrf(app, {
      method: "GET",
      url: `/api/datasets/${dataset.id}`,
      cookies: { [SESSION_COOKIE]: owner.session },
    });
    expect(
      read.json<{ dataset: { columns: { unit?: string }[] } }>().dataset.columns[1]?.unit,
    ).toBe("EUR");
    // Rows of a source come from the provider only: cell edits are refused like any read-only set.
    expect(read.json<{ dataset: { readOnly: boolean } }>().dataset.readOnly).toBe(true);
  });

  it("uses an editor's name and follows a redirect within the provider's origin", async () => {
    const owner = await workspace("api-name");
    const response = await create(owner.session, owner.workspaceId, {
      provider: "frankfurter",
      params: { route: "redirect-same" },
      name: "  Rates  ",
    });
    expect(response.statusCode, response.body).toBe(201);
    const { dataset } = apiSourceCreatedSchema.parse(response.json());
    expect(dataset).toMatchObject({ name: "Rates", rowCount: 2 });
    expect(hits).toEqual([
      `127.0.0.1:${port()}/redirect-same?days=3`,
      `127.0.0.1:${port()}/ok?days=2`,
    ]);
  });
});

describe("the shared cache", () => {
  it("serves an identical request within the lifetime with no outbound call", async () => {
    const first = await workspace("cache-a");
    const second = await workspace("cache-b");
    const body = { provider: "frankfurter", params: { days: 4, route: "ok" } };
    expect((await create(first.session, first.workspaceId, body)).statusCode).toBe(201);
    // Another workspace, same parameters in another key order, default filled in: one request.
    const again = await create(second.session, second.workspaceId, {
      provider: "frankfurter",
      params: { route: "ok", days: 4 },
    });
    expect(again.statusCode).toBe(201);
    expect(apiSourceCreatedSchema.parse(again.json()).source.fromCache).toBe(true);
    expect(apiSourceCreatedSchema.parse(again.json()).dataset.rowCount).toBe(4);
    expect(hits).toHaveLength(1);

    // Other parameters are another request.
    await create(second.session, second.workspaceId, {
      provider: "frankfurter",
      params: { route: "ok", days: 5 },
    });
    expect(hits).toHaveLength(2);

    // Once the entry expires, the provider is asked again and the entry renewed.
    const key = {
      provider: "frankfurter" as const,
      paramsHash: paramsHash({ route: "ok", days: 4 }),
    };
    await db.apiCache.update({
      where: { provider_paramsHash: key },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await create(first.session, first.workspaceId, body);
    expect(apiSourceCreatedSchema.parse(expired.json()).source.fromCache).toBe(false);
    expect(hits).toHaveLength(3);
    const renewed = await db.apiCache.findUniqueOrThrow({ where: { provider_paramsHash: key } });
    expect(renewed.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
  });

  it("never caches a response that fails validation", async () => {
    const owner = await workspace("cache-bad");
    for (let i = 0; i < 2; i += 1) {
      const response = await create(owner.session, owner.workspaceId, {
        provider: "frankfurter",
        params: { route: "bad-shape" },
      });
      expect(response.statusCode).toBe(502);
    }
    expect(hits).toHaveLength(2);
    expect(await db.apiCache.count()).toBe(0);
  });
});

describe("provider failures", () => {
  const cases = [
    ["slow", "timeout", "The provider did not answer within 0.3 seconds."],
    ["stall", "timeout", "The provider did not answer within 0.3 seconds."],
    ["big", "too_large", "The provider’s response is larger than 0.00390625 MB."],
    ["big-chunked", "too_large", "The provider’s response is larger than 0.00390625 MB."],
    ["error", "http_error", "The provider answered with an error (HTTP 500)."],
    [
      "limited",
      "http_error",
      "The provider is getting too many requests from this server’s network. Try again later.",
    ],
    ["bad-shape", "invalid_response", "The provider’s response was not in the expected format."],
    ["not-json", "invalid_response", "The provider’s response was not in the expected format."],
    ["bad-cell", "invalid_response", "The provider’s response was not in the expected format."],
    [
      "redirect-other",
      "redirect_refused",
      "The provider redirected to another site, which is not allowed.",
    ],
    ["redirect-loop", "http_error", "The provider answered with an error (HTTP 302)."],
  ] as const;

  it.each(cases)("%s answers 502 %s and creates nothing", async (route, code, message) => {
    const owner = await workspace(`fail-${route}`);
    const before = await datasetCount(owner.workspaceId);
    const started = performance.now();
    const response = await create(owner.session, owner.workspaceId, {
      provider: "frankfurter",
      params: { route },
    });
    expect(response.statusCode, response.body).toBe(502);
    expect(apiProviderFailedSchema.parse(response.json())).toEqual({
      error: "provider_failed",
      code,
      message,
      ...(route === "error" ? { status: 500 } : {}),
      ...(route === "limited" ? { status: 429 } : {}),
      ...(route === "redirect-loop" ? { status: 302 } : {}),
    });
    expect(await datasetCount(owner.workspaceId)).toBe(before);
    expect(await db.apiCache.count()).toBe(0);
    if (code === "timeout") expect(performance.now() - started).toBeLessThan(2000);
    if (route === "redirect-other") {
      // The other origin was never requested.
      expect(hits).toEqual([`127.0.0.1:${port()}/redirect-other?days=3`]);
    }
    if (route === "redirect-loop") expect(hits).toHaveLength(3);
  });

  it("refuses a provider URL outside the provider's origins before any request", async () => {
    await expect(
      fetchProviderJson(new URL(`http://localhost:${port()}/ok`), [ORIGIN], limits),
    ).rejects.toThrow("outside its origins");
    expect(hits).toEqual([]);
  });
});

describe("no user-supplied URLs", () => {
  it("refuses URLs, unknown fields, unknown providers, and bad parameters without a request", async () => {
    const owner = await workspace("ssrf");
    const refused: [object, Record<string, string>][] = [
      [
        { provider: "frankfurter", params: { route: "ok" }, url: "http://169.254.169.254/" },
        { _: "Unexpected fields." },
      ],
      [
        { provider: "frankfurter", params: { route: "ok", url: "http://169.254.169.254/" } },
        { params: "Unexpected fields: url." },
      ],
      [
        { provider: "frankfurter", params: { route: "ok", baseUrl: `${ORIGIN}/x` } },
        { params: "Unexpected fields: baseUrl." },
      ],
      [
        { provider: "https://evil.example/rates", params: {} },
        { provider: "Choose Open-Meteo or Frankfurter." },
      ],
      [{ provider: "open_meteo", params: {} }, { provider: "This provider is not available yet." }],
      [{ provider: "frankfurter", params: { route: "../../etc" } }, { "params.route": "" }],
      [{ provider: "frankfurter", params: { route: "ok", days: 99 } }, { "params.days": "" }],
      [{ provider: "frankfurter", params: "route=ok" }, { params: "" }],
    ];
    for (const [body, fields] of refused) {
      const response = await create(owner.session, owner.workspaceId, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      const answer = response.json<{ error: string; fields: Record<string, string> }>();
      expect(answer.error).toBe("invalid_input");
      for (const [field, message] of Object.entries(fields)) {
        expect(answer.fields[field], JSON.stringify(body)).toBeDefined();
        if (message !== "") expect(answer.fields[field]).toBe(message);
      }
    }
    expect(hits).toEqual([]);
    expect(await datasetCount(owner.workspaceId)).toBe(0);
  });
});

describe("permissions and limits", () => {
  it("lets only editors and admins create sources, checked before any request", async () => {
    const owner = await workspace("api-perm");
    const viewer = await register("api-viewer");
    const editor = await register("api-editor");
    const outsider = await register("api-outsider");
    await db.membership.createMany({
      data: [
        { workspaceId: owner.workspaceId, userId: viewer.userId, role: "viewer" },
        { workspaceId: owner.workspaceId, userId: editor.userId, role: "editor" },
      ],
    });
    const body = { provider: "frankfurter", params: { route: "ok" } };
    expect((await create(viewer.session, owner.workspaceId, body)).statusCode).toBe(403);
    expect((await create(outsider.session, owner.workspaceId, body)).statusCode).toBe(404);
    expect((await create(null, owner.workspaceId, body)).statusCode).toBe(401);
    expect((await create(owner.session, randomUUID(), body)).statusCode).toBe(404);
    expect(hits).toEqual([]);
    expect((await create(editor.session, owner.workspaceId, body)).statusCode).toBe(201);
  });

  it("limits how many sources one user creates", async () => {
    const limited = await buildApp({
      appOrigin: TEST_APP_ORIGIN,
      db,
      authRateLimits: NO_AUTH_RATE_LIMITS,
      apiProviders: providers,
      apiFetchLimits: limits,
      apiSourceCreateLimit: { burst: 2, perSecond: 2 / 3600 },
    });
    try {
      const owner = await uploadHelpers(limited, db).workspace("api-limit");
      const statuses: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const response = await injectWithCsrf(limited, {
          method: "POST",
          url: `/api/workspaces/${owner.workspaceId}/api-sources`,
          payload: { provider: "frankfurter", params: { route: "ok" } },
          cookies: { [SESSION_COOKIE]: owner.session },
        });
        statuses.push(response.statusCode);
      }
      expect(statuses).toEqual([201, 201, 429]);
      // The second came from the cache; the refused third made no request.
      expect(hits).toHaveLength(1);
    } finally {
      await limited.close();
    }
  });
});
