import { randomUUID } from "node:crypto";
import type { OpRejectedPayload, OpSubmitAck } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const url = await listen(app);

const opened: Socket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.close();
});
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

async function workspace(account: Account, name: string): Promise<string> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name },
    cookies: { [SESSION_COOKIE]: account.session },
  });
  return response.json<{ workspace: { id: string } }>().workspace.id;
}

/** A new bar chart on its own copy of the Sample data. */
async function sampleChart(account: Account, workspaceId: string) {
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: account.session },
  });
  expect(created.statusCode).toBe(201);
  const { id } = created.json<{ chart: { id: string } }>().chart;
  const chart = await db.chart.findUniqueOrThrow({
    where: { id },
    select: { datasetId: true, dataset: { select: { columns: true } } },
  });
  const [month, visits] = chart.dataset.columns as { id: string }[];
  return { id, datasetId: chart.datasetId, month: month?.id ?? "", visits: visits?.id ?? "" };
}
type SampleChart = Awaited<ReturnType<typeof sampleChart>>;

function comparisonWith(chart: SampleChart, other: SampleChart) {
  return {
    datasetId: other.datasetId,
    joinColumnId: chart.month,
    comparisonJoinColumnId: other.month,
    y: [other.visits],
    layout: "overlay",
  };
}

interface Client {
  socket: Socket;
  events: { name: string; payload: unknown }[];
}

async function joined(account: Account, chartId: string): Promise<Client> {
  const socket = await openSocket(url, { session: account.session });
  opened.push(socket);
  const client: Client = { socket, events: [] };
  socket.onAny((name: string, payload: unknown) => client.events.push({ name, payload }));
  expect(await socket.emitWithAck("chart:join", { chartId })).toMatchObject({ ok: true });
  client.events.length = 0;
  return client;
}

function submit(client: Client, op: object): Promise<OpSubmitAck> {
  return client.socket.emitWithAck("op:submit", op) as Promise<OpSubmitAck>;
}

function save(chartId: string, value: unknown, baseRevision = 0, target = "comparison") {
  const opId = randomUUID();
  return { opId, chartId, scope: "chart", baseRevision, kind: "setField", target, value };
}

function read(account: Account, chartId: string) {
  return app.inject({
    method: "GET",
    url: `/api/charts/${chartId}/comparison`,
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

interface Read {
  comparison: {
    revision: number;
    output: { rows: { data: Record<string, unknown> }[] };
  };
}

const updates = (client: Client) =>
  client.events.filter(({ name }) => name === "comparison:updated").map(({ payload }) => payload);

let editor: Account;
let other: Account;
let viewer: Account;
let outsider: Account;
let workspaceId: string;

beforeAll(async () => {
  editor = await register("editor");
  other = await register("other");
  viewer = await register("viewer");
  outsider = await register("outsider");
  workspaceId = await workspace(editor, "Comparison team");
  await db.membership.createMany({
    data: [
      { workspaceId, userId: other.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
    ],
  });
});

describe("a chart's comparison", () => {
  it("is null without one, and gives its dataset's rows to everyone who can view the chart", async () => {
    const chart = await sampleChart(editor, workspaceId);
    const second = await sampleChart(editor, workspaceId);
    expect((await read(viewer, chart.id)).json()).toEqual({ comparison: null });

    const client = await joined(editor, chart.id);
    const op = save(chart.id, comparisonWith(chart, second));
    expect(await submit(client, op)).toEqual({ ok: true, opId: op.opId, revision: 1 });

    const response = await read(viewer, chart.id);
    expect(response.statusCode).toBe(200);
    const { comparison } = response.json<Read>();
    expect(comparison).toMatchObject({
      status: "ok",
      datasetId: second.datasetId,
      revision: 1,
      output: { ok: true },
    });
    expect(comparison.output.rows.map(({ data }) => data[second.visits])).toEqual([
      120, 145, 170, 155,
    ]);
    expect((await read(outsider, chart.id)).statusCode).toBe(404);
  });

  it("cannot name a dataset of another workspace, or one that does not exist", async () => {
    const chart = await sampleChart(editor, workspaceId);
    // Even one the editor owns elsewhere.
    const elsewhere = await sampleChart(editor, await workspace(editor, "Elsewhere"));
    const client = await joined(editor, chart.id);
    for (const value of [
      comparisonWith(chart, elsewhere),
      { ...comparisonWith(chart, elsewhere), datasetId: randomUUID() },
    ]) {
      const op = save(chart.id, value);
      expect(await submit(client, op)).toEqual({ ok: false, opId: op.opId, code: "invalid" });
    }
    const stored = await db.chart.findUniqueOrThrow({ where: { id: chart.id } });
    expect(stored.revision).toBe(0);
    expect(stored.config).not.toHaveProperty("comparison");
  });

  it("is unavailable, without a name or data, when its dataset cannot be read", async () => {
    const chart = await sampleChart(editor, workspaceId);
    const foreign = await sampleChart(outsider, await workspace(outsider, "Secret place"));
    await db.dataset.update({ where: { id: foreign.datasetId }, data: { name: "Secret numbers" } });
    const { config } = await db.chart.findUniqueOrThrow({ where: { id: chart.id } });
    // As if the dataset had been readable when it was chosen.
    for (const datasetId of [foreign.datasetId, randomUUID()]) {
      await db.chart.update({
        where: { id: chart.id },
        data: {
          config: {
            ...(config as object),
            comparison: { ...comparisonWith(chart, foreign), datasetId },
          },
        },
      });
      const response = await read(editor, chart.id);
      expect(response.json()).toEqual({ comparison: { status: "unavailable" } });
      expect(response.body).not.toContain("Secret");
      expect(response.body).not.toContain(foreign.datasetId);
    }
  });

  it("checks the chart and its dataset again on every read", async () => {
    const chart = await sampleChart(editor, workspaceId);
    const second = await sampleChart(editor, workspaceId);
    const client = await joined(editor, chart.id);
    expect((await submit(client, save(chart.id, comparisonWith(chart, second)))).ok).toBe(true);
    const member = await register("leaving");
    await db.membership.create({ data: { workspaceId, userId: member.id, role: "viewer" } });
    const rowsShown = async () => {
      const response = await read(member, chart.id);
      return response.statusCode === 200 && response.body.includes('"rows"');
    };
    expect(await rowsShown()).toBe(true);

    // A restricted chart is closed to the viewer, though its datasets stay readable (D9).
    await db.chart.update({ where: { id: chart.id }, data: { restricted: true } });
    const restricted = await read(member, chart.id);
    expect([403, 404]).toContain(restricted.statusCode);
    expect(restricted.body).not.toContain(second.datasetId);
    await db.chart.update({ where: { id: chart.id }, data: { restricted: false } });
    expect(await rowsShown()).toBe(true);

    // Removed from the workspace: neither the chart nor the dataset.
    await db.membership.delete({
      where: { workspaceId_userId: { workspaceId, userId: member.id } },
    });
    const removed = await read(member, chart.id);
    expect(removed.statusCode).toBe(404);
    expect(removed.body).not.toContain(second.datasetId);
  });

  it("saves one of two changes made at the same time, and refuses the other", async () => {
    const chart = await sampleChart(editor, workspaceId);
    const second = await sampleChart(editor, workspaceId);
    const third = await sampleChart(editor, workspaceId);
    const [a, b] = [await joined(editor, chart.id), await joined(other, chart.id)];
    const ops = [
      save(chart.id, comparisonWith(chart, second)),
      save(chart.id, comparisonWith(chart, third)),
    ] as const;
    const acks = await Promise.all([submit(a, ops[0]), submit(b, ops[1])]);
    const won = acks[0].ok ? 0 : 1;
    expect(acks[1 - won]).toMatchObject({ ok: false, code: "conflict" });
    const stored = async () =>
      (await db.chart.findUniqueOrThrow({ where: { id: chart.id } })).config as {
        comparison: { datasetId: string; layout: string } | null;
      };
    expect((await stored()).comparison).toEqual(ops[won].value);

    // Other settings do not conflict with it; a type switch that changes it does.
    expect((await submit(a, save(chart.id, "New", 0, "title"))).ok).toBe(true);
    expect((await submit(a, save(chart.id, "line", 0, "type"))).ok).toBe(true);
    expect((await submit(a, save(chart.id, ops[won].value, 1))).ok).toBe(true);
    expect((await submit(a, save(chart.id, "heatmap", 0, "type"))).ok).toBe(true);
    expect((await stored()).comparison?.layout).toBe("side-by-side");
    expect(await submit(b, save(chart.id, null, 4))).toMatchObject({ code: "conflict" });
    expect((await submit(b, save(chart.id, null, 5))).ok).toBe(true);
    expect((await stored()).comparison).toBeNull();
  });

  it("tells the comparing chart about edits and new steps, and is view-only there", async () => {
    const chart = await sampleChart(editor, workspaceId);
    const second = await sampleChart(editor, workspaceId);
    const unrelated = await sampleChart(editor, workspaceId);
    const watching = await joined(viewer, chart.id);
    const elsewhere = await joined(viewer, unrelated.id);
    const comparing = await joined(editor, chart.id);
    expect((await submit(comparing, save(chart.id, comparisonWith(chart, second)))).ok).toBe(true);

    const source = await joined(editor, second.id);
    const { datasetId } = second;
    const row = await db.datasetRow.findFirstOrThrow({
      where: { datasetId },
      orderBy: { position: "asc" },
    });
    const setCell = (chartId: string) => ({
      opId: randomUUID(),
      chartId,
      scope: "dataset",
      baseRevision: 1,
      kind: "setCell",
      target: { datasetId, rowId: row.rowId, columnId: second.visits },
      value: 999,
    });
    expect((await submit(source, setCell(second.id))).ok).toBe(true);
    await expect.poll(() => updates(watching)).toEqual([{ datasetId, datasetRevision: 2 }]);
    const edited = (await read(viewer, chart.id)).json<Read>().comparison;
    expect(edited.revision).toBe(2);
    expect(edited.output.rows[0]?.data[second.visits]).toBe(999);

    const condition = { columnId: second.visits, op: "gt", value: 500 };
    const saved = await injectWithCsrf(app, {
      method: "PUT",
      url: `/api/datasets/${datasetId}/pipeline`,
      payload: {
        steps: [{ id: randomUUID(), type: "filter", condition }],
        basePipelineVersion: 0,
      },
      cookies: { [SESSION_COOKIE]: editor.session },
    });
    expect(saved.statusCode).toBe(200);
    await expect.poll(() => updates(watching).at(-1)).toEqual({ datasetId, datasetRevision: 3 });
    expect((await read(viewer, chart.id)).json<Read>().comparison.output.rows).toHaveLength(1);

    // Its operations go only to its own charts, and it cannot be edited through this one.
    expect(watching.events.map(({ name }) => name)).not.toContain("dataset:updated");
    const dataOps = watching.events.filter(
      ({ name, payload }) =>
        name === "op:applied" && (payload as { scope: string }).scope === "dataset",
    );
    expect(dataOps).toEqual([]);
    expect(elsewhere.events).toEqual([]);
    const refused: OpRejectedPayload[] = [];
    comparing.socket.on("op:rejected", (payload: OpRejectedPayload) => refused.push(payload));
    expect(await submit(comparing, setCell(chart.id))).toMatchObject({ ok: false });
    await expect.poll(() => refused.map(({ code }) => code)).toEqual(["forbidden"]);
  });
});
