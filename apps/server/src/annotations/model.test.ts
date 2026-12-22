import { randomUUID } from "node:crypto";
import type { Annotation, AnnotationSummary, Comment } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";

// Annotations and comment threads (EXP-05, PRD D54): who may create, resolve, edit, and delete;
// per-chart numbering; orphaning in the transaction that removes the target; and live events to
// the chart's room only (V-EXP-05-1, V-EXP-05-3 server parts).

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

/** A new bar chart on its own copy of the Sample data, with its rows in order. */
async function sampleChart(workspaceId: string) {
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/charts`,
    payload: { type: "bar" },
    cookies: { [SESSION_COOKIE]: admin.session },
  });
  expect(created.statusCode).toBe(201);
  const { id } = created.json<{ chart: { id: string } }>().chart;
  const chart = await db.chart.findUniqueOrThrow({
    where: { id },
    select: { datasetId: true, dataset: { select: { columns: true } } },
  });
  const [month, visits] = chart.dataset.columns as { id: string }[];
  const rows = await db.datasetRow.findMany({
    where: { datasetId: chart.datasetId },
    orderBy: { position: "asc" },
    select: { rowId: true, data: true },
  });
  return {
    id,
    datasetId: chart.datasetId,
    month: month?.id ?? "",
    visits: visits?.id ?? "",
    rows: rows.map(({ rowId, data }) => ({ rowId, data: data as Record<string, unknown> })),
  };
}
type SampleChart = Awaited<ReturnType<typeof sampleChart>>;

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

const named = (client: Client, name: string) =>
  client.events.filter((event) => event.name === name).map(({ payload }) => payload);

/** Waits until `client` received `count` events called `name`, and returns them. */
async function received(client: Client, name: string, count = 1) {
  await vi.waitFor(() => expect(named(client, name)).toHaveLength(count));
  return named(client, name);
}

function call(
  account: Account,
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  payload?: object,
) {
  return injectWithCsrf(app, {
    method,
    url: `/api${path}`,
    ...(payload === undefined ? {} : { payload }),
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

function list(account: Account, chartId: string) {
  return app.inject({
    method: "GET",
    url: `/api/charts/${chartId}/annotations`,
    cookies: { [SESSION_COOKIE]: account.session },
  });
}

async function annotate(account: Account, chartId: string, anchor: object, body = "Look here") {
  const response = await call(account, "POST", `/charts/${chartId}/annotations`, { anchor, body });
  expect(response.statusCode).toBe(201);
  return response.json<{ annotation: Annotation }>().annotation;
}

async function reply(account: Account, annotationId: string, body: string) {
  const response = await call(account, "POST", `/annotations/${annotationId}/comments`, { body });
  expect(response.statusCode).toBe(201);
  return response.json<{ comment: Comment }>().comment;
}

const point = (chart: SampleChart, row = 0) => ({
  kind: "point",
  rowId: chart.rows[row]?.rowId,
  seriesKey: chart.visits,
});

function rowOp(
  chart: SampleChart,
  kind: "deleteRow" | "setCell",
  target: object,
  value: unknown = null,
) {
  return {
    opId: randomUUID(),
    chartId: chart.id,
    scope: "dataset",
    baseRevision: 1,
    kind,
    target: { datasetId: chart.datasetId, ...target },
    value,
  };
}

let admin: Account;
let editor: Account;
let viewer: Account;
let otherViewer: Account;
let outsider: Account;
let workspaceId: string;

beforeAll(async () => {
  admin = await register("admin");
  editor = await register("editor");
  viewer = await register("viewer");
  otherViewer = await register("other");
  outsider = await register("outsider");
  const created = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: "Annotation team" },
    cookies: { [SESSION_COOKIE]: admin.session },
  });
  workspaceId = created.json<{ workspace: { id: string } }>().workspace.id;
  await db.membership.createMany({
    data: [
      { workspaceId, userId: editor.id, role: "editor" },
      { workspaceId, userId: viewer.id, role: "viewer" },
      { workspaceId, userId: otherViewer.id, role: "viewer" },
    ],
  });
});

describe("creating annotations", () => {
  it("lets a viewer annotate a point, numbers per chart, and sends it live to the room", async () => {
    const chart = await sampleChart(workspaceId);
    const watching = await joined(editor, chart.id);
    const author = await joined(viewer, chart.id);

    const ack = (await author.socket.emitWithAck("annotation:create", {
      chartId: chart.id,
      anchor: point(chart),
      body: "  Why the dip?  ",
    })) as { ok: true; annotation: Annotation };
    expect(ack).toMatchObject({
      ok: true,
      annotation: {
        chartId: chart.id,
        number: 1,
        anchor: point(chart),
        status: "open",
        orphaned: false,
        authorId: viewer.id,
        authorName: "viewer tester",
        comments: [{ position: 1, authorId: viewer.id, body: "Why the dip?", deleted: false }],
      },
    });
    const [created] = await received(watching, "annotation:created");
    expect(created).toEqual({ annotation: ack.annotation });

    // A region, then a category: numbers go on, and a deleted number is never reused.
    const region = await annotate(editor, chart.id, {
      kind: "region",
      axis: "y",
      from: 100,
      to: 150,
    });
    expect(region.number).toBe(2);
    expect((await call(admin, "DELETE", `/annotations/${region.id}`)).statusCode).toBe(204);
    const category = await annotate(otherViewer, chart.id, {
      kind: "category",
      columnId: chart.month,
      value: chart.rows[1]?.data[chart.month],
      seriesKey: chart.visits,
    });
    expect(category.number).toBe(3);

    const listed = await list(viewer, chart.id);
    expect(listed.statusCode).toBe(200);
    const { annotations } = listed.json<{ annotations: Annotation[] }>();
    expect(annotations.map((a) => a.number)).toEqual([1, 3]);
  });

  it("refuses outsiders as if the chart did not exist, and anchors that are not on the chart", async () => {
    const chart = await sampleChart(workspaceId);
    expect((await list(outsider, chart.id)).statusCode).toBe(404);
    const outside = await call(outsider, "POST", `/charts/${chart.id}/annotations`, {
      anchor: point(chart),
      body: "Hello",
    });
    expect(outside.statusCode).toBe(404);

    const socket = await openSocket(url, { session: outsider.session });
    opened.push(socket);
    expect(
      await socket.emitWithAck("annotation:create", {
        chartId: chart.id,
        anchor: point(chart),
        body: "Hello",
      }),
    ).toEqual({ ok: false, code: "not_found" });

    // A row of another dataset, an empty comment, and mixed region ends.
    const other = await sampleChart(workspaceId);
    const foreign = await call(viewer, "POST", `/charts/${chart.id}/annotations`, {
      anchor: point(other),
      body: "Hello",
    });
    expect(foreign.statusCode).toBe(400);
    const empty = await call(viewer, "POST", `/charts/${chart.id}/annotations`, {
      anchor: point(chart),
      body: "   ",
    });
    expect(empty.statusCode).toBe(400);
    const mixed = await call(viewer, "POST", `/charts/${chart.id}/annotations`, {
      anchor: { kind: "region", axis: "x", from: "Jan", to: 3 },
      body: "Hello",
    });
    expect(mixed.statusCode).toBe(400);
    expect(await db.annotation.count({ where: { chartId: chart.id } })).toBe(0);
  });
});

describe("threads", () => {
  it("adds replies in order, live; authors edit and delete their own; admins delete any", async () => {
    const chart = await sampleChart(workspaceId);
    const watching = await joined(otherViewer, chart.id);
    const annotation = await annotate(viewer, chart.id, point(chart));
    const first = annotation.comments[0] as Comment;
    const second = await reply(editor, annotation.id, "Seasonal, I think");
    const third = await reply(otherViewer, annotation.id, "Agreed");
    expect([first.position, second.position, third.position]).toEqual([1, 2, 3]);
    const live = await received(watching, "comment:created", 2);
    expect(live).toEqual([
      { chartId: chart.id, comment: second },
      { chartId: chart.id, comment: third },
    ]);

    // Only the author edits a comment.
    const others = await call(otherViewer, "PATCH", `/comments/${first.id}`, { body: "Mine now" });
    expect(others.statusCode).toBe(403);
    const edited = await call(viewer, "PATCH", `/comments/${first.id}`, {
      body: "Why the dip in Feb?",
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({ comment: { body: "Why the dip in Feb?", edited: true } });
    await received(watching, "comment:updated");

    // The author deletes their own; another viewer may not; an admin deletes anyone's.
    expect((await call(viewer, "DELETE", `/comments/${second.id}`)).statusCode).toBe(403);
    expect((await call(otherViewer, "DELETE", `/comments/${third.id}`)).statusCode).toBe(200);
    const removed = await call(admin, "DELETE", `/comments/${second.id}`);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toMatchObject({
      comment: { position: 2, deleted: true, body: null, authorId: null, authorName: null },
    });
    await received(watching, "comment:deleted", 2);
    // A deleted comment is gone for good: it cannot be edited or deleted again.
    expect((await call(admin, "DELETE", `/comments/${second.id}`)).statusCode).toBe(404);

    const { annotations } = (await list(viewer, chart.id)).json<{ annotations: Annotation[] }>();
    expect(annotations[0]?.comments.map((c) => [c.position, c.deleted, c.body])).toEqual([
      [1, false, "Why the dip in Feb?"],
      [2, true, null],
      [3, true, null],
    ]);
    // The next reply goes after the deleted ones.
    expect((await reply(viewer, annotation.id, "Thanks")).position).toBe(4);
  });

  it("lets the author or an editor resolve and reopen, and the author, an editor, or an admin delete", async () => {
    const chart = await sampleChart(workspaceId);
    const watching = await joined(otherViewer, chart.id);
    const annotation = await annotate(viewer, chart.id, point(chart));

    const status = (account: Account, value: string) =>
      call(account, "PATCH", `/annotations/${annotation.id}`, { status: value });
    expect((await status(otherViewer, "resolved")).statusCode).toBe(403);
    const resolved = await status(viewer, "resolved");
    expect(resolved.json()).toMatchObject({ annotation: { status: "resolved", version: 2 } });
    const reopened = await status(editor, "open");
    expect(reopened.json()).toMatchObject({ annotation: { status: "open", version: 3 } });
    // The same status again changes nothing and sends nothing.
    expect((await status(editor, "open")).json()).toMatchObject({ annotation: { version: 3 } });
    const updates = (await received(watching, "annotation:updated", 2)) as {
      annotation: AnnotationSummary;
    }[];
    expect(updates.map(({ annotation: a }) => a.status)).toEqual(["resolved", "open"]);

    // Another viewer may not delete it; its author may, and an admin may delete anyone's.
    expect((await call(otherViewer, "DELETE", `/annotations/${annotation.id}`)).statusCode).toBe(
      403,
    );
    expect((await call(viewer, "DELETE", `/annotations/${annotation.id}`)).statusCode).toBe(204);
    const byOther = await annotate(otherViewer, chart.id, point(chart, 1));
    const socket = await joined(admin, chart.id);
    expect(
      await socket.socket.emitWithAck("annotation:delete", { annotationId: byOther.id }),
    ).toEqual({ ok: true });
    expect(await received(watching, "annotation:deleted", 2)).toEqual([
      { chartId: chart.id, annotationId: annotation.id },
      { chartId: chart.id, annotationId: byOther.id },
    ]);
    expect(await db.comment.count({ where: { annotationId: annotation.id } })).toBe(0);
  });
});

describe("orphaning", () => {
  it("orphans a point and its category when the row is deleted, in the same commit, after the op", async () => {
    const chart = await sampleChart(workspaceId);
    const onPoint = await annotate(viewer, chart.id, point(chart, 2));
    const onCategory = await annotate(viewer, chart.id, {
      kind: "category",
      columnId: chart.month,
      value: chart.rows[2]?.data[chart.month],
      seriesKey: chart.visits,
    });
    const onRegion = await annotate(viewer, chart.id, {
      kind: "region",
      axis: "y",
      from: 0,
      to: 500,
    });
    const onOther = await annotate(viewer, chart.id, point(chart, 0));
    await call(viewer, "PATCH", `/annotations/${onPoint.id}`, { status: "resolved" });

    const watching = await joined(otherViewer, chart.id);
    const author = await joined(editor, chart.id);
    const op = rowOp(chart, "deleteRow", { rowId: chart.rows[2]?.rowId });
    expect(await author.socket.emitWithAck("op:submit", op)).toMatchObject({ ok: true });

    // The annotations changed in the operation's own transaction.
    const stored = await db.annotation.findMany({
      where: { chartId: chart.id },
      orderBy: { number: "asc" },
      select: { id: true, orphaned: true, status: true },
    });
    expect(stored).toEqual([
      { id: onPoint.id, orphaned: true, status: "resolved" },
      { id: onCategory.id, orphaned: true, status: "open" },
      { id: onRegion.id, orphaned: false, status: "open" },
      { id: onOther.id, orphaned: false, status: "open" },
    ]);

    // After the operation, so the marker is gone when the thread says so.
    await received(watching, "annotation:updated", 2);
    const names = watching.events.map(({ name }) => name);
    expect(names.indexOf("op:applied")).toBeLessThan(names.indexOf("annotation:updated"));
    const updates = named(watching, "annotation:updated") as { annotation: AnnotationSummary }[];
    expect(updates.map(({ annotation }) => [annotation.id, annotation.orphaned])).toEqual([
      [onPoint.id, true],
      [onCategory.id, true],
    ]);
    // Still listed, and still repliable and resolvable.
    expect((await reply(otherViewer, onPoint.id, "It was removed")).position).toBe(2);
    const reopened = await call(viewer, "PATCH", `/annotations/${onPoint.id}`, { status: "open" });
    expect(reopened.json()).toMatchObject({ annotation: { orphaned: true, status: "open" } });
  });

  it("keeps a point on its row when the value changes, and orphans a category only when its value is gone", async () => {
    const chart = await sampleChart(workspaceId);
    const onPoint = await annotate(viewer, chart.id, point(chart, 1));
    const monthOf = (row: number) => chart.rows[row]?.data[chart.month];
    const onCategory = await annotate(viewer, chart.id, {
      kind: "category",
      columnId: chart.month,
      value: monthOf(1),
      seriesKey: chart.visits,
    });
    const watching = await joined(otherViewer, chart.id);
    const author = await joined(editor, chart.id);
    const rowId = chart.rows[1]?.rowId;

    // The point's value changes: the annotation keeps its row, so the marker moves with it.
    const value = rowOp(chart, "setCell", { rowId, columnId: chart.visits }, 999);
    expect(await author.socket.emitWithAck("op:submit", value)).toMatchObject({ ok: true });
    // Another row takes the category's value first: the category is still there.
    const copy = rowOp(
      chart,
      "setCell",
      { rowId: chart.rows[0]?.rowId, columnId: chart.month },
      monthOf(1),
    );
    expect(await author.socket.emitWithAck("op:submit", copy)).toMatchObject({ ok: true });
    const renamed = rowOp(chart, "setCell", { rowId, columnId: chart.month }, "Renamed");
    expect(await author.socket.emitWithAck("op:submit", renamed)).toMatchObject({ ok: true });
    await received(watching, "op:applied", 3);
    expect(named(watching, "annotation:updated")).toEqual([]);

    // Then the last row with it changes too.
    const last = rowOp(
      chart,
      "setCell",
      { rowId: chart.rows[0]?.rowId, columnId: chart.month },
      "Other",
    );
    expect(await author.socket.emitWithAck("op:submit", last)).toMatchObject({ ok: true });
    const [update] = await received(watching, "annotation:updated");
    expect(update).toMatchObject({ annotation: { id: onCategory.id, orphaned: true } });

    const { annotations } = (await list(viewer, chart.id)).json<{ annotations: Annotation[] }>();
    expect(annotations.map((a) => [a.id, a.orphaned, a.anchor])).toEqual([
      [onPoint.id, false, point(chart, 1)],
      [onCategory.id, true, onCategory.anchor],
    ]);
  });

  it("orphans points and categories, not regions, when the chart switches to another dataset", async () => {
    const chart = await sampleChart(workspaceId);
    const other = await sampleChart(workspaceId);
    const onPoint = await annotate(viewer, chart.id, point(chart));
    const onRegion = await annotate(viewer, chart.id, {
      kind: "region",
      axis: "x",
      from: "a",
      to: "b",
    });
    const watching = await joined(otherViewer, chart.id);

    const switched = await call(editor, "PATCH", `/charts/${chart.id}`, {
      datasetId: other.datasetId,
    });
    expect(switched.statusCode).toBe(200);
    const [update] = await received(watching, "annotation:updated");
    expect(update).toMatchObject({ annotation: { id: onPoint.id, orphaned: true } });
    const regionNow = await db.annotation.findUniqueOrThrow({ where: { id: onRegion.id } });
    expect(regionNow.orphaned).toBe(false);
  });
});

describe("who receives annotations", () => {
  it("sends nothing to sockets outside the chart's room, and serves nothing without a session", async () => {
    const chart = await sampleChart(workspaceId);
    // Token viewers (links and embeds) have no session: no socket, and no annotation route.
    await expect(openSocket(url)).rejects.toThrow();
    const anonymous = await app.inject({
      method: "GET",
      url: `/api/charts/${chart.id}/annotations`,
    });
    expect(anonymous.statusCode).toBe(401);

    // A member connected but not in the chart's room, and an outsider, receive nothing.
    const elsewhere = await openSocket(url, { session: viewer.session });
    const stranger = await openSocket(url, { session: outsider.session });
    opened.push(elsewhere, stranger);
    const heard: string[] = [];
    for (const socket of [elsewhere, stranger]) socket.onAny((name: string) => heard.push(name));
    const inRoom = await joined(otherViewer, chart.id);

    const annotation = await annotate(viewer, chart.id, point(chart));
    await reply(editor, annotation.id, "Seen");
    await received(inRoom, "comment:created");
    expect(heard).toEqual([]);
  });
});
