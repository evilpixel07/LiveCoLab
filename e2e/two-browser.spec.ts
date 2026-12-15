import { randomBytes, randomUUID } from "node:crypto";
import type { APIRequestContext, BrowserContext, Page, WebSocketRoute } from "@playwright/test";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test, type TwoContexts } from "./fixtures";

// Two people in the shared workspace edit the same chart in two isolated browser contexts:
// A is the shared account (admin), B an editor who joins through an invite link.

test.use({ viewport: { width: 1440, height: 900 } });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

let stateA: StorageState;
let stateB: StorageState;

/** POSTs JSON with a CSRF token, as the app does. */
async function post(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.post(path, { headers: { "x-csrf-token": token }, data });
}

/** PUTs JSON with a CSRF token, as the app does. */
async function put(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.put(path, { headers: { "x-csrf-token": token }, data });
}

function workspaceId(): string {
  return sharedWorkspacePath().split("/").at(-1) ?? "";
}

test.beforeAll(async ({ browser }) => {
  const contextA = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const contextB = await browser.newContext();
  try {
    const invite = await post(contextA.request, `/api/workspaces/${workspaceId()}/invites`, {
      role: "editor",
    });
    expect(invite.status()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    const registered = await post(contextB.request, "/api/auth/register", {
      email: `editor-${Date.now()}@example.test`,
      displayName: "Second editor",
      password: randomBytes(16).toString("base64url"),
    });
    expect(registered.status()).toBe(201);
    const accepted = await post(contextB.request, `/api/invites/${token}/accept`, {});
    expect(accepted.ok()).toBe(true);
    stateA = await contextA.storageState();
    stateB = await contextB.storageState();
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
  }
});

/** Signs A and B in to their contexts. */
async function signIn({ a, b }: TwoContexts) {
  await Promise.all([a.context.addCookies(stateA.cookies), b.context.addCookies(stateB.cookies)]);
}

/** Creates a bar chart with a unique title as A; returns its ID, title, and editor path. */
async function createChart(request: APIRequestContext) {
  const title = `Visits ${Date.now()}`;
  const response = await post(request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    title,
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return { chartId: chart.id, title, chartPath: `${sharedWorkspacePath()}/c/${chart.id}` };
}

interface StoredSnapshot {
  revision: number;
  datasetRevision: number;
  chart: { title: string };
  columns: { id: string; name: string }[];
  rows: { id: string; data: Record<string, unknown> }[];
}

/** The chart as stored in the database, read through the API: title, revisions, Visits by month. */
async function stored(request: APIRequestContext, chartId: string) {
  const response = await request.get(`/api/charts/${chartId}`);
  expect(response.ok()).toBe(true);
  const snapshot = (await response.json()) as StoredSnapshot;
  const [month, visits] = snapshot.columns;
  return {
    title: snapshot.chart.title,
    revision: snapshot.revision,
    datasetRevision: snapshot.datasetRevision,
    visits: Object.fromEntries(
      snapshot.rows.map((row) => [row.data[month?.id ?? ""], row.data[visits?.id ?? ""]]),
    ) as Record<string, unknown>,
  };
}

/** A Socket.IO frame (engine.io message `4`, then event `2` or ack `3`, optional ack ID, JSON). */
type Frame =
  | { type: "event"; ackId: number | null; name: string; payload: Record<string, unknown> }
  | { type: "ack"; ackId: number; payload: Record<string, unknown> };

function parseFrame(message: string | Buffer): Frame | null {
  const match = /^4([23])(\d*)(\[[\s\S]*\])$/.exec(message.toString());
  if (match === null) return null;
  const args = JSON.parse(match[3] ?? "[]") as unknown[];
  const ackId = match[2] === "" ? null : Number(match[2]);
  if (match[1] === "3") {
    return ackId === null ? null : { type: "ack", ackId, payload: args[0] as Frame["payload"] };
  }
  return { type: "event", ackId, name: String(args[0]), payload: args[1] as Frame["payload"] };
}

/**
 * Records the page's Socket.IO connections and the events they receive, and counts main-frame
 * navigations (a reload or a page load would add one).
 */
function watchPage(page: Page) {
  const sockets: { url: string; closed: boolean }[] = [];
  const received: { name: string; payload: Record<string, unknown> }[] = [];
  const pollingRequests: string[] = [];
  let navigations = 0;
  page.on("websocket", (ws) => {
    const socket = { url: ws.url(), closed: false };
    sockets.push(socket);
    ws.on("close", () => (socket.closed = true));
    ws.on("framereceived", ({ payload }) => {
      const frame = parseFrame(payload);
      if (frame?.type === "event") received.push({ name: frame.name, payload: frame.payload });
    });
  });
  page.on("request", (request) => {
    if (request.url().includes("transport=polling")) pollingRequests.push(request.url());
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations += 1;
  });
  return {
    sockets,
    pollingRequests,
    navigations: () => navigations,
    /** `op:applied` payloads received, in arrival order. */
    applied: () => received.filter((e) => e.name === "op:applied").map((e) => e.payload),
    events: () => received.map((e) => e.name),
  };
}

/** Types `value` into the field and commits it with Enter, as a person would. */
async function commit(page: Page, name: string, value: string) {
  const field = page.getByRole("textbox", { name });
  await field.fill(value);
  await field.press("Enter");
}

function saveStatus(page: Page) {
  return page.getByRole("banner").getByRole("status");
}

async function openChart(page: Page, chartPath: string, title: string) {
  await page.goto(chartPath);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(saveStatus(page)).toHaveText("Saved");
}

async function pendingKeys(page: Page) {
  return page.evaluate(() =>
    Object.keys(sessionStorage).filter((key) => key.startsWith("livecolab:pending:")),
  );
}

test("title and cell edits appear live in the other browser without a reload", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  const watchA = watchPage(a.page);
  const watchB = watchPage(b.page);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  const navigationsA = watchA.navigations();
  const navigationsB = watchB.navigations();

  await commit(a.page, "Chart title", "Weekly visits");
  await expect(b.page.getByRole("heading", { level: 1, name: "Weekly visits" })).toBeVisible();
  await expect(b.page.getByRole("textbox", { name: "Chart title" })).toHaveValue("Weekly visits");

  await commit(a.page, "Visits, March", "200");
  await expect(b.page.getByRole("textbox", { name: "Visits, March" })).toHaveValue("200");

  await commit(b.page, "Month, April", "Spring");
  await expect(a.page.getByRole("textbox", { name: "Month, Spring" })).toHaveValue("Spring");
  await expect(saveStatus(a.page)).toHaveText("Saved");
  await expect(saveStatus(b.page)).toHaveText("Saved");

  // No page load or navigation in either browser; each kept one open WebSocket connection, and
  // Socket.IO never fell back to HTTP long-polling.
  expect(watchA.navigations()).toBe(navigationsA);
  expect(watchB.navigations()).toBe(navigationsB);
  for (const watch of [watchA, watchB]) {
    expect(watch.sockets).toHaveLength(1);
    expect(watch.sockets[0]?.url).toContain("/socket.io/");
    expect(watch.sockets[0]?.url).toContain("transport=websocket");
    expect(watch.sockets[0]?.closed).toBe(false);
    expect(watch.pollingRequests).toEqual([]);
  }

  const saved = await stored(a.context.request, chartId);
  expect(saved.title).toBe("Weekly visits");
  expect(saved.visits.March).toBe(200);
  expect(saved.visits.Spring).toBe(155);
});

test("saved transformation steps redraw the chart in both browsers without a reload", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  const watchB = watchPage(b.page);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  const navigationsB = watchB.navigations();
  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("img", { name: "Bar chart of Visits by Month" })).toBeVisible();
  }

  // A saves a step renaming Visits; both charts draw the output, the grids keep the raw rows.
  const snapshot = (await (await a.context.request.get(`/api/charts/${chartId}`)).json()) as {
    chart: { dataset: { id: string } };
    columns: { id: string; name: string }[];
  };
  const visits = snapshot.columns.find((column) => column.name === "Visits")?.id ?? "";
  const step = { type: "rename", id: randomUUID(), columnId: visits, name: "Weekly hits" };
  const saved = await put(
    a.context.request,
    `/api/datasets/${snapshot.chart.dataset.id}/pipeline`,
    { steps: [step], basePipelineVersion: 0 },
  );
  expect(saved.status()).toBe(200);
  for (const page of [a.page, b.page]) {
    await expect(
      page.getByRole("img", { name: "Bar chart of Weekly hits by Month" }),
    ).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Visits, March" })).toBeVisible();
  }

  // A cell edit still reaches the other browser, and the chart keeps drawing the steps' output.
  await commit(b.page, "Visits, March", "200");
  await expect(a.page.getByRole("textbox", { name: "Visits, March" })).toHaveValue("200");
  await expect(
    a.page.getByRole("img", { name: "Bar chart of Weekly hits by Month" }),
  ).toBeVisible();
  expect(watchB.navigations()).toBe(navigationsB);
});

test("concurrent edits to different fields and cells are all kept", async ({ twoContexts }) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);

  await Promise.all([
    (async () => {
      await commit(a.page, "Chart title", "Visits by month");
      await commit(a.page, "Visits, March", "301");
    })(),
    (async () => {
      await commit(b.page, "Visits, April", "402");
      await commit(b.page, "Visits, January", "103");
    })(),
  ]);

  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("heading", { level: 1, name: "Visits by month" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Visits, March" })).toHaveValue("301");
    await expect(page.getByRole("textbox", { name: "Visits, April" })).toHaveValue("402");
    await expect(page.getByRole("textbox", { name: "Visits, January" })).toHaveValue("103");
    await expect(page.getByRole("textbox", { name: "Visits, February" })).toHaveValue("145");
    await expect(saveStatus(page)).toHaveText("Saved");
  }
  const saved = await stored(a.context.request, chartId);
  expect(saved.title).toBe("Visits by month");
  expect(saved.visits).toEqual({ January: 103, February: 145, March: 301, April: 402 });
  expect(saved.revision).toBe(1);
  expect(saved.datasetRevision).toBe(1 + 3);
});

test("concurrent edits to the same field converge on the last committed value", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  const watchB = watchPage(b.page);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);

  // 50 title edits from each browser at once, paced to stay under the per-user rate limit. Typing
  // 100 edits takes about 25 s locally, close to the default 30 s test timeout.
  test.slow();
  const edits = 50;
  const editTitle = async (page: Page, who: string) => {
    for (let i = 1; i <= edits; i += 1) {
      await commit(page, "Chart title", `${who} title ${i}`);
      await page.waitForTimeout(50);
    }
  };
  await Promise.all([editTitle(a.page, "A"), editTitle(b.page, "B")]);
  await expect(saveStatus(a.page)).toHaveText("Saved", { timeout: 15_000 });
  await expect(saveStatus(b.page)).toHaveText("Saved", { timeout: 15_000 });

  // Every edit committed: the chart revision counts all of them, and B saw each one broadcast.
  const saved = await stored(a.context.request, chartId);
  expect(saved.revision).toBe(2 * edits);
  const titleOps = watchB.applied().filter((op) => op.target === "title");
  expect(titleOps.map((op) => op.revision)).toEqual(
    Array.from({ length: 2 * edits }, (_, i) => i + 1),
  );
  const last = titleOps.at(-1);
  expect(saved.title).toBe(last?.value);
  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("heading", { level: 1, name: saved.title })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Chart title" })).toHaveValue(saved.title);
  }
  await expect(a.page.getByRole("alert")).toHaveCount(0);
  await expect(b.page.getByRole("alert")).toHaveCount(0);
});

/** One WebSocket the page created: whether its handshake completed and whether it has closed. */
interface SocketAttempt {
  opened: boolean;
  closed: boolean;
}

/**
 * Records every WebSocket the page creates, from inside the page, so a test can tell an open
 * connection from a closed one and a successful reconnect from a failed attempt. Call before the
 * page loads.
 */
async function recordSockets(page: Page) {
  await page.addInitScript(() => {
    const Native = window.WebSocket;
    const attempts: { opened: boolean; closed: boolean }[] = [];
    Object.assign(window, { __socketAttempts: attempts });
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        const attempt = { opened: false, closed: false };
        attempts.push(attempt);
        this.addEventListener("open", () => (attempt.opened = true));
        this.addEventListener("close", () => (attempt.closed = true));
      }
    };
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { __socketAttempts: SocketAttempt[] }).__socketAttempts,
    );
}

/**
 * Routes the page's Socket.IO connections through a test-only proxy that records the opIds of
 * the `op:submit` frames the page sends, the acks the server returns for them, and the events
 * the page receives. `cut()` closes the open connection and sets `blocked`; while `blocked` is
 * set, every new connection is closed at once. With `dropNextAck` set, the next `op:submit` is
 * forwarded and committed, but its ack (and the page's own `op:applied` for it) is dropped and
 * the connection is cut, so the page never hears that the edit committed.
 */
async function proxySocket(page: Page) {
  const proxy = {
    blocked: false,
    dropNextAck: false,
    submits: [] as string[],
    acks: [] as { opId: string; payload: Record<string, unknown> }[],
    received: [] as { name: string; payload: Record<string, unknown> }[],
    cut,
    /** Names of the events received after the first `from` of them. */
    eventsSince(from: number) {
      return proxy.received.slice(from).map((e) => e.name);
    },
  };
  const open = new Set<{ client: WebSocketRoute; server: WebSocketRoute }>();
  function cut() {
    proxy.blocked = true;
    for (const link of open) {
      void link.client.close();
      void link.server.close();
    }
    open.clear();
  }
  await page.routeWebSocket(/\/socket\.io\//, (ws: WebSocketRoute) => {
    if (proxy.blocked) {
      void ws.close();
      return;
    }
    const server = ws.connectToServer();
    const link = { client: ws, server };
    open.add(link);
    // With a close handler set, Playwright no longer forwards the page's close to the server.
    ws.onClose(() => {
      if (open.delete(link)) void server.close();
    });
    const sentOps = new Map<number, string>();
    let target: string | null = null;
    ws.onMessage((message) => {
      const frame = parseFrame(message);
      if (frame?.type === "event" && frame.name === "op:submit" && frame.ackId !== null) {
        const opId = String(frame.payload.opId);
        proxy.submits.push(opId);
        sentOps.set(frame.ackId, opId);
        if (proxy.dropNextAck && target === null) {
          target = opId;
          proxy.dropNextAck = false;
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = parseFrame(message);
      if (frame?.type === "ack" && sentOps.has(frame.ackId)) {
        const opId = sentOps.get(frame.ackId) ?? "";
        proxy.acks.push({ opId, payload: frame.payload });
        if (opId === target) {
          cut();
          return;
        }
      }
      if (frame?.type === "event") {
        if (frame.name === "op:applied" && frame.payload.opId === target) return;
        proxy.received.push({ name: frame.name, payload: frame.payload });
      }
      ws.send(message);
    });
  });
  return proxy;
}

test("an edit made offline is saved once on reconnect and both browsers converge", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  const watchB = watchPage(b.page);
  const socketsB = await recordSockets(b.page);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  const before = await stored(a.context.request, chartId);
  expect(await socketsB()).toEqual([{ opened: true, closed: false }]);

  // Offline mode closes B's open WebSocket, and every reconnect attempt fails while offline.
  await b.context.setOffline(true);
  await expect.poll(async () => (await socketsB())[0]?.closed).toBe(true);
  await expect(saveStatus(b.page)).toHaveText("Reconnecting…");
  await expect.poll(async () => (await socketsB()).length, { timeout: 10_000 }).toBeGreaterThan(1);

  await commit(b.page, "Chart title", "Edited offline");
  await expect(b.page.getByRole("heading", { level: 1, name: "Edited offline" })).toBeVisible();
  expect(await pendingKeys(b.page)).toHaveLength(1);
  // A keeps editing while B is away; B gets this edit in the replay when it rejoins.
  await commit(a.page, "Visits, March", "222");
  await expect(saveStatus(a.page)).toHaveText("Saved");
  await expect(a.page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const offline = await socketsB();
  expect(offline.slice(1).every((attempt) => !attempt.opened && attempt.closed)).toBe(true);
  expect(offline.filter((attempt) => attempt.opened)).toHaveLength(1);

  await b.context.setOffline(false);
  await expect(saveStatus(b.page)).toHaveText("Saved", { timeout: 30_000 });
  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("heading", { level: 1, name: "Edited offline" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Visits, March" })).toHaveValue("222");
  }
  expect(await pendingKeys(b.page)).toEqual([]);
  expect(watchB.events()).toContain("chart:replay");
  // Back online, one new connection opened and stayed open.
  const online = await socketsB();
  expect(online.filter((attempt) => attempt.opened)).toHaveLength(2);
  expect(online.at(-1)).toEqual({ opened: true, closed: false });

  // B's offline edit advanced the chart revision by exactly one; A's cell edit the dataset's.
  const after = await stored(a.context.request, chartId);
  expect(after.title).toBe("Edited offline");
  expect(after.revision).toBe(before.revision + 1);
  expect(after.datasetRevision).toBe(before.datasetRevision + 1);
  expect(after.visits.March).toBe(222);
});

/**
 * A edits the title through `proxy` with `dropNextAck` set: the edit commits (B shows it), but A
 * loses the ack and the connection, and keeps the edit pending. Returns its opId.
 */
async function loseAck(
  { a, b }: TwoContexts,
  proxy: Awaited<ReturnType<typeof proxySocket>>,
  value: string,
) {
  proxy.dropNextAck = true;
  await commit(a.page, "Chart title", value);
  await expect(b.page.getByRole("heading", { level: 1, name: value })).toBeVisible();
  await expect(saveStatus(a.page)).toHaveText("Reconnecting…");
  expect(await pendingKeys(a.page)).toHaveLength(1);
  expect(proxy.submits).toHaveLength(1);
  expect(proxy.acks).toHaveLength(1);
  return proxy.submits[0] ?? "";
}

test("after a lost ack, recovery by snapshot resends the same opId and it is applied once", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  const watchB = watchPage(b.page);
  const proxy = await proxySocket(a.page);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  const before = await stored(a.context.request, chartId);

  const opId = await loseAck(twoContexts, proxy, "Saved once");
  // B edits three cells while A is away, so A's dataset is more operations behind than the e2e
  // server's OP_RETENTION (2) and A's rejoin is answered with a snapshot instead of a replay.
  await commit(b.page, "Visits, January", "11");
  await commit(b.page, "Visits, February", "12");
  await commit(b.page, "Visits, March", "13");
  await expect(saveStatus(b.page)).toHaveText("Saved");
  const from = proxy.received.length;

  // A reconnects in the same tab. The snapshot cannot show which edit committed, so A resends
  // the pending edit with its original opId, and the server returns the original ack. A's
  // reconnect backoff grew while B was editing and can reach its 30 s maximum, and this test
  // took up to 29 s locally, so it gets the slow timeout (90 s).
  test.slow();
  proxy.blocked = false;
  await expect(saveStatus(a.page)).toHaveText("Saved", { timeout: 45_000 });
  expect(proxy.eventsSince(from)).toContain("chart:snapshot");
  expect(proxy.eventsSince(from)).not.toContain("chart:replay");
  expect(proxy.submits).toEqual([opId, opId]);
  expect(proxy.acks).toHaveLength(2);
  expect(proxy.acks[1]?.payload).toEqual(proxy.acks[0]?.payload);
  expect(proxy.acks[1]?.payload).toEqual({ ok: true, opId, revision: before.revision + 1 });
  expect(await pendingKeys(a.page)).toEqual([]);

  // Applied once: the chart revision advanced by one, and B got one broadcast for it.
  const after = await stored(a.context.request, chartId);
  expect(after.title).toBe("Saved once");
  expect(after.revision).toBe(before.revision + 1);
  expect(after.datasetRevision).toBe(before.datasetRevision + 3);
  expect(after.visits).toMatchObject({ January: 11, February: 12, March: 13 });
  expect(watchB.applied().filter((op) => op.opId === opId)).toHaveLength(1);
  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("heading", { level: 1, name: "Saved once" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Visits, March" })).toHaveValue("13");
  }
});

test("after a lost ack, recovery by replay confirms the edit by opId without resending", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  const watchB = watchPage(b.page);
  const proxy = await proxySocket(a.page);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  const before = await stored(a.context.request, chartId);

  const opId = await loseAck(twoContexts, proxy, "Saved once");
  const from = proxy.received.length;

  // A reconnects in the same tab. The replay already contains the committed edit, so A confirms
  // the pending edit by its opId and does not send it again.
  proxy.blocked = false;
  await expect(saveStatus(a.page)).toHaveText("Saved", { timeout: 30_000 });
  const replay = proxy.received.slice(from).find((e) => e.name === "chart:replay");
  const chartOps = (replay?.payload.chartOps ?? []) as { opId: string }[];
  expect(chartOps.map((op) => op.opId)).toEqual([opId]);
  expect(proxy.eventsSince(from)).not.toContain("chart:snapshot");
  expect(proxy.submits).toEqual([opId]);
  expect(await pendingKeys(a.page)).toEqual([]);

  const after = await stored(a.context.request, chartId);
  expect(after.title).toBe("Saved once");
  expect(after.revision).toBe(before.revision + 1);
  expect(watchB.applied().filter((op) => op.opId === opId)).toHaveLength(1);
  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("heading", { level: 1, name: "Saved once" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Chart title" })).toHaveValue("Saved once");
  }
});

test("a pending edit survives a reload and is sent once with the same opId", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { chartId, title, chartPath } = await createChart(a.context.request);
  const watchB = watchPage(b.page);
  const proxy = await proxySocket(a.page);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  const before = await stored(a.context.request, chartId);

  // A's connection is cut before the edit, so the edit waits in the queue unsent.
  proxy.cut();
  await expect(saveStatus(a.page)).toHaveText("Reconnecting…");
  await commit(a.page, "Chart title", "Kept across reload");
  const keys = await pendingKeys(a.page);
  expect(keys).toHaveLength(1);
  const queued = (await a.page.evaluate(
    (key) => JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown,
    keys[0] ?? "",
  )) as { opId: string }[];
  expect(queued).toHaveLength(1);
  const opId = queued[0]?.opId ?? "";
  expect(proxy.submits).toEqual([]);

  // Connections stay blocked until the old page is gone, so only the reloaded page can send.
  await a.page.reload({ waitUntil: "commit" });
  proxy.blocked = false;
  await expect(saveStatus(a.page)).toHaveText("Saved", { timeout: 30_000 });
  expect(proxy.submits).toEqual([opId]);
  expect(proxy.acks).toEqual([
    { opId, payload: { ok: true, opId, revision: before.revision + 1 } },
  ]);
  expect(await pendingKeys(a.page)).toEqual([]);

  const after = await stored(a.context.request, chartId);
  expect(after.title).toBe("Kept across reload");
  expect(after.revision).toBe(before.revision + 1);
  expect(watchB.applied().filter((op) => op.opId === opId)).toHaveLength(1);
  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("heading", { level: 1, name: "Kept across reload" })).toBeVisible();
  }
});
