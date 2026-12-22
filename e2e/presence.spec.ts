import { randomBytes } from "node:crypto";
import type { APIRequestContext, BrowserContext, Locator, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Presence on a chart (COL-01, V-COL-01-1) in two isolated browser contexts: A is the shared
// account ("Shared tester", an admin), B a viewer who joins through an invite link.

test.use({ viewport: { width: 1440, height: 900 } });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

let stateA: StorageState;
let stateB: StorageState;

/** The DESIGN.md series colors, which collaborators take one each. */
const SERIES_COLORS = [
  "rgb(79, 70, 200)",
  "rgb(8, 127, 140)",
  "rgb(180, 83, 9)",
  "rgb(183, 45, 104)",
  "rgb(37, 99, 166)",
];

async function post(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.post(path, { headers: { "x-csrf-token": token }, data });
}

function workspaceId(): string {
  return sharedWorkspacePath().split("/").at(-1) ?? "";
}

test.beforeAll(async ({ browser }) => {
  const contextA = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const contextB = await browser.newContext();
  try {
    const invite = await post(contextA.request, `/api/workspaces/${workspaceId()}/invites`, {
      role: "viewer",
    });
    expect(invite.status()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    const registered = await post(contextB.request, "/api/auth/register", {
      email: `presence-${Date.now()}@example.test`,
      displayName: "Viewer Vi",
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

async function createChart(request: APIRequestContext) {
  const title = `Presence ${Date.now()}`;
  const response = await post(request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    title,
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return { title, chartPath: `${sharedWorkspacePath()}/c/${chart.id}` };
}

async function openChart(page: Page, chartPath: string, title: string) {
  await page.goto(chartPath);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(page.getByRole("img", { name: /^Bar chart of Visits by Month/ })).toBeVisible();
}

/** The header's avatar stack, named by everyone else on the chart. */
function stack(page: Page): Locator {
  return page.getByRole("button", { name: /^Also on this chart: / });
}

/** Where the chart's frame is on the page: cursors are placed inside it. */
async function frameBox(page: Page) {
  const box = await page.locator(".chart-canvas-frame").boundingBox();
  if (box === null) throw new Error("no chart frame");
  return box;
}

test("shows who is on the chart and their cursors, live, and nothing once they leave", async ({
  twoContexts: { a, b },
}) => {
  test.setTimeout(90_000);
  await Promise.all([a.context.addCookies(stateA.cookies), b.context.addCookies(stateB.cookies)]);
  const { title, chartPath } = await createChart(a.context.request);

  await openChart(a.page, chartPath, title);
  // Alone on the chart: no stack (the owner chose to list only the others).
  await expect(stack(a.page)).toHaveCount(0);

  // B joins: A's stack names B within 2 seconds (AC-COL-01-1).
  await openChart(b.page, chartPath, title);
  await expect(stack(a.page)).toHaveAccessibleName("Also on this chart: Viewer Vi", {
    timeout: 2000,
  });
  await expect(stack(b.page)).toHaveAccessibleName("Also on this chart: Shared tester");
  const avatar = stack(a.page).locator(".presence-avatar");
  await expect(avatar).toHaveText("VV");
  const avatarColor = await avatar.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(SERIES_COLORS).toContain(avatarColor);

  // A click lists the names; Escape closes the list and gives the focus back.
  await stack(a.page).click();
  await expect(stack(a.page)).toHaveAttribute("aria-expanded", "true");
  const list = a.page.locator(".presence-panel");
  await expect(list).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveText(["Viewer Vi"]);
  await expectNoAxeViolations(a.page);
  await a.page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(stack(a.page)).toBeFocused();

  // B's pointer over the chart: A sees it at the same place on the chart, named, in B's color.
  // Both charts are the same size, so the same place is the same offset in the frame.
  const sentCursors: number[] = [];
  b.page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      if (String(payload).includes('"presence:cursor"')) sentCursors.push(Date.now());
    }),
  );
  // The socket opened before the listener; a reload starts one it can watch.
  await b.page.reload();
  await expect(b.page.getByRole("img", { name: /^Bar chart of Visits by Month/ })).toBeVisible();
  await expect(stack(a.page)).toHaveAccessibleName("Also on this chart: Viewer Vi");
  const frameB = await frameBox(b.page);
  const offset = { x: frameB.width * 0.45, y: frameB.height * 0.5 };
  await b.page.mouse.move(frameB.x + offset.x - 40, frameB.y + offset.y);
  await b.page.mouse.move(frameB.x + offset.x, frameB.y + offset.y, { steps: 4 });
  const cursor = a.page.locator(".presence-cursor");
  await expect(cursor).toHaveCount(1, { timeout: 2000 });
  await expect(cursor).toContainText("Viewer Vi");
  const frameA = await frameBox(a.page);
  await expect
    .poll(async () => {
      const box = await cursor.locator("svg").boundingBox();
      return box === null
        ? Infinity
        : Math.hypot(box.x - frameA.x - offset.x, box.y - frameA.y - offset.y);
    })
    .toBeLessThan(4);
  const cursorColor = await cursor
    .locator(".presence-cursor-name")
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(cursorColor).toBe(avatarColor);
  // The cursor never takes A's pointer.
  expect(await cursor.evaluate((element) => getComputedStyle(element).pointerEvents)).toBe("none");

  // A second of quick moves sends at most 20 cursors (AC-COL-01-2).
  const before = sentCursors.length;
  const started = Date.now();
  for (let step = 0; step < 100; step += 1) {
    await b.page.mouse.move(frameB.x + offset.x + (step % 40) * 3, frameB.y + offset.y);
  }
  const elapsed = Date.now() - started;
  await b.page.waitForTimeout(100);
  const sent = sentCursors.length - before;
  expect(sent).toBeGreaterThan(0);
  expect(sent).toBeLessThanOrEqual(Math.ceil(((elapsed + 100) / 1000) * 20) + 1);

  // B's pointer leaves the chart: A's cursor goes.
  await b.page.mouse.move(5, 5);
  await expect(cursor).toHaveCount(0, { timeout: 2000 });

  // B closes the tab: A's stack goes within 2 seconds.
  await b.page.close();
  await expect(stack(a.page)).toHaveCount(0, { timeout: 2000 });
});

test("keeps the avatar stack a touch target in the phone header", async ({
  twoContexts: { a, b },
}) => {
  await Promise.all([a.context.addCookies(stateA.cookies), b.context.addCookies(stateB.cookies)]);
  const { title, chartPath } = await createChart(a.context.request);
  await a.page.setViewportSize({ width: 360, height: 780 });
  await openChart(a.page, chartPath, title);
  await openChart(b.page, chartPath, title);

  await expect(stack(a.page)).toHaveAccessibleName("Also on this chart: Viewer Vi", {
    timeout: 2000,
  });
  const box = await stack(a.page).boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(44);
  expect(box?.width).toBeGreaterThanOrEqual(44);
  // The header still fits the screen.
  expect(await a.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    360,
  );
  await stack(a.page).click();
  await expect(a.page.locator(".presence-panel").getByRole("listitem")).toHaveText(["Viewer Vi"]);
  await expectNoAxeViolations(a.page);
});
