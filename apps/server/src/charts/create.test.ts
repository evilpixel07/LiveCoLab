import { randomUUID } from "node:crypto";
import { CHART_TYPES, isValidChartConfig } from "@livecolab/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

interface Account {
  id: string;
  session: string;
}

async function register(label: string): Promise<Account> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `${label}-${randomUUID()}@example.com`,
      displayName: `${label} tester`,
      password: "a long enough password",
    },
  });
  expect(response.statusCode).toBe(201);
  return {
    id: response.json<{ user: { id: string } }>().user.id,
    session: cookieValue(response, SESSION_COOKIE),
  };
}

function get(account: Account, url: string) {
  return app.inject({ method: "GET", url, cookies: { [SESSION_COOKIE]: account.session } });
}

function post(account: Account | null, url: string, payload: object) {
  const cookies: Record<string, string> =
    account === null ? {} : { [SESSION_COOKIE]: account.session };
  return injectWithCsrf(app, { method: "POST", url, payload, cookies });
}

interface ChartSummary {
  id: string;
  title: string;
  type: string;
  dataset: { id: string; name: string };
  updatedAt: string;
}

let admin: Account;
let editor: Account;
let viewer: Account;
let outsider: Account;
let workspaceId: string;
let chartsUrl: string;

beforeAll(async () => {
  admin = await register("admin");
  editor = await register("editor");
  viewer = await register("viewer");
  outsider = await register("outsider");
  const created = await post(admin, "/api/workspaces", { name: "Charts team" });
  workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  chartsUrl = `/api/workspaces/${workspaceId}/charts`;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
  // The outsider administers a workspace of their own.
  await post(outsider, "/api/workspaces", { name: "Elsewhere" });
});

describe("POST /api/workspaces/:id/charts", () => {
  it("lets an editor create a bar chart bound to a new Sample data dataset", async () => {
    const response = await post(editor, chartsUrl, { type: "bar" });
    expect(response.statusCode).toBe(201);
    const { chart } = response.json<{ chart: ChartSummary }>();
    expect(chart).toEqual({
      id: expect.any(String),
      title: "Monthly visits",
      type: "bar",
      dataset: { id: expect.any(String), name: "Sample data" },
      updatedAt: expect.any(String),
    });

    // The stored chart takes its workspace from the URL's stored workspace, starts at revision
    // 0, and is not restricted. Its dataset is in the same workspace with the four sample rows.
    const stored = await db.chart.findUniqueOrThrow({ where: { id: chart.id } });
    expect(stored).toEqual(
      expect.objectContaining({
        workspaceId,
        datasetId: chart.dataset.id,
        type: "bar",
        revision: 0,
        restricted: false,
      }),
    );
    const dataset = await db.dataset.findUniqueOrThrow({ where: { id: chart.dataset.id } });
    expect(dataset).toEqual(expect.objectContaining({ workspaceId, revision: 1 }));
    expect(await db.datasetRow.count({ where: { datasetId: dataset.id } })).toBe(4);

    // The overview lists it for every member.
    for (const member of [admin, editor, viewer]) {
      const list = await get(member, chartsUrl);
      expect(list.statusCode).toBe(200);
      expect(list.json<{ charts: ChartSummary[] }>().charts).toContainEqual(chart);
    }
  });

  it("creates one chart of each type with Sample data that suits it, mapped by its config", async () => {
    // Column names the config maps, per type: x, then y, then the heatmap value.
    const expected = {
      bar: {
        title: "Monthly visits",
        columns: ["Month", "Visits"],
        mapped: ["Month", "Visits"],
        rows: [
          ["January", 120],
          ["February", 145],
          ["March", 170],
          ["April", 155],
        ],
      },
      line: {
        title: "Monthly visits",
        columns: ["Month", "Visits"],
        mapped: ["Month", "Visits"],
        rows: [
          ["January", 120],
          ["February", 145],
          ["March", 170],
          ["April", 155],
        ],
      },
      scatter: {
        title: "Visits and sign-ups",
        columns: ["Month", "Visits", "Sign-ups"],
        mapped: ["Visits", "Sign-ups"],
        rows: [
          ["January", 120, 12],
          ["February", 145, 18],
          ["March", 170, 21],
          ["April", 155, 17],
        ],
      },
      heatmap: {
        title: "Visits by channel",
        columns: ["Month", "Channel", "Visits"],
        mapped: ["Month", "Channel", "Visits"],
        rows: [
          ["January", "Web", 72],
          ["January", "Mobile", 48],
          ["February", "Web", 87],
          ["February", "Mobile", 58],
          ["March", "Web", 102],
          ["March", "Mobile", 68],
          ["April", "Web", 93],
          ["April", "Mobile", 62],
        ],
      },
    } as const;
    for (const type of CHART_TYPES) {
      const response = await post(editor, chartsUrl, { type });
      expect(response.statusCode, type).toBe(201);
      const { chart } = response.json<{ chart: ChartSummary }>();
      expect(chart).toMatchObject({ type, title: expected[type].title });

      const stored = await db.chart.findUniqueOrThrow({
        where: { id: chart.id },
        select: { type: true, config: true, dataset: { select: { columns: true } } },
      });
      const columns = stored.dataset.columns as { id: string; name: string; type: string }[];
      expect(
        columns.map((c) => c.name),
        type,
      ).toEqual(expected[type].columns);
      const name = (id: unknown) => columns.find((c) => c.id === id)?.name;
      const encoding = (stored.config as { encoding: { x: string; y: string[]; value?: string } })
        .encoding;
      const mapped = [encoding.x, ...encoding.y, encoding.value].filter(Boolean).map(name);
      expect(mapped, type).toEqual(expected[type].mapped);
      expect(isValidChartConfig(type, stored.config), type).toBe(true);

      const rows = await db.datasetRow.findMany({
        where: { datasetId: chart.dataset.id },
        orderBy: { position: "asc" },
        select: { data: true },
      });
      const values = rows.map(({ data }) =>
        columns.map((c) => (data as Record<string, unknown>)[c.id]),
      );
      expect(values, type).toEqual(expected[type].rows);
    }
  });

  it("binds a new chart to an existing dataset of the workspace with no mappings", async () => {
    const first = (await post(editor, chartsUrl, { type: "bar" })).json<{ chart: ChartSummary }>()
      .chart;
    const datasets = await db.dataset.count({ where: { workspaceId } });
    const response = await post(editor, chartsUrl, {
      type: "scatter",
      datasetId: first.dataset.id,
    });
    expect(response.statusCode).toBe(201);
    const { chart } = response.json<{ chart: ChartSummary }>();
    expect(chart).toMatchObject({ type: "scatter", title: "Sample data", dataset: first.dataset });
    expect(await db.dataset.count({ where: { workspaceId } })).toBe(datasets);
    const stored = await db.chart.findUniqueOrThrow({ where: { id: chart.id } });
    expect(stored).toMatchObject({ datasetId: first.dataset.id, workspaceId, config: {} });
  });

  it("refuses a dataset of another workspace or one that does not exist, the same way", async () => {
    const elsewhere = (await get(outsider, "/api/workspaces")).json<{
      workspaces: { id: string }[];
    }>().workspaces[0]?.id;
    const theirs = await post(outsider, `/api/workspaces/${elsewhere}/charts`, { type: "bar" });
    const theirDataset = theirs.json<{ chart: ChartSummary }>().chart.dataset.id;
    const before = await db.chart.count({ where: { workspaceId } });
    for (const datasetId of [theirDataset, randomUUID()]) {
      const response = await post(editor, chartsUrl, { type: "bar", datasetId });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: "invalid_input",
        fields: { datasetId: "Choose a dataset in this workspace." },
      });
    }
    expect(await db.chart.count({ where: { workspaceId } })).toBe(before);
    // A viewer is still refused before the dataset is looked at.
    const viewerResponse = await post(viewer, chartsUrl, { type: "bar", datasetId: theirDataset });
    expect(viewerResponse.statusCode).toBe(403);
  });

  it("lets an admin create one with a title, trimmed", async () => {
    const response = await post(admin, chartsUrl, { type: "bar", title: "  Q1 visits  " });
    expect(response.statusCode).toBe(201);
    expect(response.json<{ chart: ChartSummary }>().chart.title).toBe("Q1 visits");
  });

  it("refuses a viewer with 403 and creates nothing", async () => {
    const before = await db.chart.count({ where: { workspaceId } });
    const datasets = await db.dataset.count({ where: { workspaceId } });
    const response = await post(viewer, chartsUrl, { type: "bar" });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "forbidden" });
    expect(await db.chart.count({ where: { workspaceId } })).toBe(before);
    expect(await db.dataset.count({ where: { workspaceId } })).toBe(datasets);
  });

  it("answers 404 to non-members and for unknown or malformed workspaces, 401 without a session", async () => {
    const before = await db.chart.count();
    for (const url of [
      chartsUrl,
      `/api/workspaces/${randomUUID()}/charts`,
      "/api/workspaces/nope/charts",
    ]) {
      const response = await post(outsider, url, { type: "bar" });
      expect(response.statusCode, url).toBe(404);
      expect(response.json()).toEqual({ error: "not_found" });
    }
    expect((await get(outsider, chartsUrl)).statusCode).toBe(404);
    const anonymous = await post(null, chartsUrl, { type: "bar" });
    expect(anonymous.statusCode).toBe(401);
    expect(await db.chart.count()).toBe(before);
  });

  it("rejects unknown chart types, bad titles, and unexpected fields with field errors", async () => {
    const before = await db.chart.count({ where: { workspaceId } });
    const choose = "Choose a bar, line, scatter, or heatmap chart.";
    const cases: [object, Record<string, string>][] = [
      [{}, { type: choose }],
      [{ type: "pie" }, { type: choose }],
      [{ type: "bar", title: "   " }, { title: "Enter a chart title." }],
      [
        { type: "bar", title: "x".repeat(81) },
        { title: "Use a chart title of at most 80 characters." },
      ],
      [{ type: "bar", workspaceId: randomUUID() }, { _: "Unexpected fields." }],
    ];
    for (const [payload, fields] of cases) {
      const response = await post(editor, chartsUrl, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.json()).toEqual({ error: "invalid_input", fields });
    }
    expect(await db.chart.count({ where: { workspaceId } })).toBe(before);
  });
});

describe("GET /api/workspaces/:id/charts", () => {
  it("lists charts newest first and leaves out restricted ones the caller cannot view", async () => {
    const first = (await post(editor, chartsUrl, { type: "bar", title: "First" })).json<{
      chart: ChartSummary;
    }>().chart;
    const hidden = (await post(editor, chartsUrl, { type: "bar", title: "Hidden" })).json<{
      chart: ChartSummary;
    }>().chart;
    const last = (await post(editor, chartsUrl, { type: "bar", title: "Last" })).json<{
      chart: ChartSummary;
    }>().chart;
    // Restricting charts has no API yet; set the stored flag directly.
    await db.chart.update({ where: { id: hidden.id }, data: { restricted: true } });

    const listedIds = async (member: Account) =>
      (await get(member, chartsUrl)).json<{ charts: ChartSummary[] }>().charts.map((c) => c.id);
    for (const member of [editor, viewer]) {
      const ids = await listedIds(member);
      expect(ids).not.toContain(hidden.id);
      expect(ids.indexOf(last.id)).toBeLessThan(ids.indexOf(first.id));
    }
    // Admins always see every chart.
    expect(await listedIds(admin)).toContain(hidden.id);
  });
});
