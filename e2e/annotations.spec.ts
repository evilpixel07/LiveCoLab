import { randomBytes } from "node:crypto";
import type { APIRequestContext, BrowserContext, Locator, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test, type TwoContexts } from "./fixtures";

// Comments on a chart (EXP-05) in two isolated browser contexts: A is the shared account (an
// admin), B a viewer who joins through an invite link. Viewers may annotate (A1).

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
      email: `commenter-${Date.now()}@example.test`,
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

async function signIn({ a, b }: TwoContexts) {
  await Promise.all([a.context.addCookies(stateA.cookies), b.context.addCookies(stateB.cookies)]);
}

/** A bar chart of the Sample data's Visits by Month, created by A; its title and path. */
async function createChart(request: APIRequestContext) {
  const title = `Visits ${Date.now()}`;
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
  await page.getByRole("tab", { name: "Comments" }).click();
}

function comments(page: Page): Locator {
  return page.getByRole("tabpanel", { name: "Comments" });
}

/** The thread's summary button, by its number. */
function thread(page: Page, number: number): Locator {
  return comments(page).getByRole("button", { name: new RegExp(`^Comment ${number}: `) });
}

/** The comments of thread `number`, once it is open. */
function threadComments(page: Page, number: number): Locator {
  return comments(page).getByRole("list", { name: `Comments in thread ${number}` });
}

/** What the chart's markers say, one line each: where they are drawn. */
function markers(page: Page): Locator {
  return page.getByRole("list", { name: "Comment markers" }).getByRole("listitem");
}

/** Presses Tab until `target` has the focus, as a keyboard user gets there. */
async function tabTo(page: Page, target: Locator) {
  for (let presses = 0; presses < 60; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Tab never reached the element");
}

/** Turns comment mode on, then comments on March's bar from the keyboard. */
async function commentOnMarch(page: Page, body: string) {
  const toggle = page.getByRole("button", { name: "Comment", exact: true });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const plot = page.getByRole("application", { name: "Chart values" });
  await tabTo(page, plot);
  const spoken = plot.locator("[aria-live]");
  await expect(spoken).toHaveText("Month: January. Visits: 120");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(spoken).toHaveText("Month: March. Visits: 170");
  await page.keyboard.press("Enter");
  const form = comments(page).getByRole("form", { name: "New comment" });
  await expect(form).toContainText("On Visits, March: 170");
  await expect(form.getByRole("textbox", { name: "Comment" })).toBeFocused();
  await page.keyboard.type(body);
  await form.getByRole("button", { name: "Post comment" }).click();
  await expect(form).toBeHidden();
}

/** The plot's box on the page, inside the axes (the bar chart's grid margins). */
async function plotBox(page: Page) {
  const box = await page.locator(".chart-canvas").boundingBox();
  if (box === null) throw new Error("no chart canvas");
  // Bar charts keep 64 px on the left and 24 px on the right; the legend is on top.
  return { left: box.x + 64, right: box.x + box.width - 24, top: box.y + 48, bottom: box.y + 300 };
}

/** The middle of category `index` of `count` on the x axis. */
async function categoryX(page: Page, index: number, count: number) {
  const { left, right } = await plotBox(page);
  return left + ((index + 0.5) * (right - left)) / count;
}

/**
 * The top of March's marker on the canvas: the first pixel of the marker color from the top,
 * in the middle of March's bar (the pin stands above the bar).
 */
async function markerTop(page: Page, x: number): Promise<number> {
  const canvas = page.locator(".chart-canvas canvas").first();
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("no canvas");
  const top = await canvas.evaluate((element: HTMLCanvasElement, cssX: number) => {
    const context = element.getContext("2d");
    if (context === null) return -1;
    const ratio = element.width / element.clientWidth;
    const column = context.getImageData(Math.round(cssX * ratio), 0, 1, element.height).data;
    for (let y = 0; y < element.height; y += 1) {
      const [r = 0, g = 0, b = 0] = column.slice(y * 4, y * 4 + 3);
      // The primary token, #4f46c8.
      if (Math.abs(r - 0x4f) < 12 && Math.abs(g - 0x46) < 12 && Math.abs(b - 0xc8) < 12) {
        return y / ratio;
      }
    }
    return -1;
  }, x - box.x);
  expect(top).toBeGreaterThan(0);
  return box.y + top;
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("a viewer's point and an admin's range, with replies, edits, and resolve, appear live in both browsers", async ({
  twoContexts,
}, testInfo) => {
  test.slow();
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { title, chartPath } = await createChart(a.context.request);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  await expect(comments(a.page)).toContainText("No comments yet");

  // B, a viewer, comments on March's bar; both see thread 1 and its marker at once.
  await commentOnMarch(b.page, "Why the jump in March?");
  for (const page of [a.page, b.page]) {
    await expect(thread(page, 1)).toContainText("Visits, March: 170");
    await expect(thread(page, 1)).toContainText("Why the jump in March?");
    await expect(markers(page)).toHaveText(["Comment 1: Visits, March: 170"]);
  }
  // B's new thread is open on B's screen, with its marker selected.
  await expect(thread(b.page, 1)).toHaveAttribute("aria-expanded", "true");

  // A drags across February and March in comment mode: a range, numbered 2.
  await a.page.getByRole("button", { name: "Comment", exact: true }).click();
  const y = (await plotBox(a.page)).bottom - 40;
  await a.page.mouse.move(await categoryX(a.page, 1, 4), y);
  await a.page.mouse.down();
  await a.page.mouse.move(await categoryX(a.page, 1.5, 4), y, { steps: 4 });
  await a.page.mouse.move(await categoryX(a.page, 2, 4), y, { steps: 4 });
  await a.page.mouse.up();
  const form = comments(a.page).getByRole("form", { name: "New comment" });
  await expect(form).toContainText("On Month from February to March");
  await form.getByRole("textbox", { name: "Comment" }).fill("Spring campaign ran here.");
  await form.getByRole("button", { name: "Post comment" }).click();
  for (const page of [a.page, b.page]) {
    await expect(thread(page, 2)).toContainText("Month from February to March");
    await expect(markers(page)).toHaveText([
      "Comment 1: Visits, March: 170",
      "Comment 2: Month from February to March",
    ]);
  }
  await attachScreenshot(a.page, testInfo, "a point and a range");

  // A replies in thread 1; the reply reaches B, after B's comment.
  await thread(a.page, 1).click();
  await comments(a.page).getByRole("textbox", { name: "Reply" }).fill("The newsletter went out.");
  await comments(a.page).getByRole("button", { name: "Reply", exact: true }).click();
  await expect(threadComments(b.page, 1).getByRole("listitem")).toHaveCount(2);
  await expect(threadComments(b.page, 1).getByRole("listitem").nth(1)).toContainText(
    "The newsletter went out.",
  );

  // B may edit and delete only B's own comment; the edit reaches A.
  const own = threadComments(b.page, 1).getByRole("listitem").nth(0);
  const others = threadComments(b.page, 1).getByRole("listitem").nth(1);
  await expect(others.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await expect(others.getByRole("button", { name: "Delete" })).toHaveCount(0);
  await own.getByRole("button", { name: "Edit" }).click();
  await own.getByRole("textbox", { name: "Edit comment" }).fill("Why the jump in March, again?");
  await own.getByRole("button", { name: "Save" }).click();
  await expect(threadComments(a.page, 1).getByRole("listitem").first()).toContainText(
    "Why the jump in March, again?",
  );
  await expect(threadComments(a.page, 1).getByRole("listitem").first()).toContainText("edited");

  // B cannot resolve A's range; A, an admin, deletes B's comment, which leaves a placeholder.
  await thread(b.page, 2).click();
  await expect(comments(b.page).getByRole("button", { name: "Resolve" })).toHaveCount(0);
  const first = threadComments(a.page, 1).getByRole("listitem").first();
  await first.getByRole("button", { name: "Delete" }).click();
  const dialog = a.page.getByRole("alertdialog", { name: "Delete this comment?" });
  await dialog.getByRole("button", { name: "Delete comment" }).click();
  await thread(b.page, 1).click();
  for (const page of [a.page, b.page]) {
    await expect(threadComments(page, 1).getByRole("listitem").first()).toHaveText(
      "Comment deleted",
    );
  }

  // B, its author, resolves thread 1: it moves to Resolved and its marker leaves the chart.
  await comments(b.page).getByRole("button", { name: "Resolve" }).click();
  const resolved = comments(a.page).getByRole("region", { name: "Resolved" });
  await expect(resolved.getByRole("button", { name: /^Comment 1: / })).toBeVisible();
  await thread(a.page, 1).click(); // closes A's open thread
  await expect(markers(a.page)).toHaveText(["Comment 2: Month from February to March"]);
  await comments(a.page).getByRole("checkbox", { name: "Show resolved on the chart" }).check();
  await expect(markers(a.page)).toHaveCount(2);
  await expectNoAxeViolations(a.page);
  await attachScreenshot(a.page, testInfo, "comments inspector");
});

test("a marker follows its point's value, opens its thread, and shows Target removed once the row is deleted", async ({
  twoContexts,
}, testInfo) => {
  test.slow();
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  // Without animation, the bars and the marker are where they end up when the test looks.
  await Promise.all([a.page, b.page].map((page) => page.emulateMedia({ reducedMotion: "reduce" })));
  const { title, chartPath } = await createChart(a.context.request);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  await commentOnMarch(a.page, "Check this value.");
  await expect(markers(b.page)).toHaveText(["Comment 1: Visits, March: 170"]);

  // A changes March's value: the marker moves with the bar in both browsers.
  const visits = a.page.getByRole("textbox", { name: "Visits, March" });
  await visits.fill("90");
  await visits.press("Enter");
  for (const page of [a.page, b.page]) {
    await expect(markers(page)).toHaveText(["Comment 1: Visits, March: 90"]);
  }

  // B selects the marker on the chart: its thread opens and the marker is drawn selected.
  await expect(thread(b.page, 1)).toHaveAttribute("aria-expanded", "false");
  const x = await categoryX(b.page, 2, 4);
  await b.page.mouse.click(x, (await markerTop(b.page, x)) + 6);
  await expect(thread(b.page, 1)).toHaveAttribute("aria-expanded", "true");
  await expect(threadComments(b.page, 1)).toContainText("Check this value.");
  await attachScreenshot(b.page, testInfo, "selected marker");

  // A deletes March: the annotation stays listed, orphaned, and its marker is gone.
  await a.page.getByRole("button", { name: "Delete March" }).click();
  await a.page
    .getByRole("alertdialog", { name: "Delete this row?" })
    .getByRole("button", { name: "Delete row" })
    .click();
  for (const page of [a.page, b.page]) {
    await expect(thread(page, 1)).toContainText("Target removed");
    await expect(markers(page)).toHaveCount(0);
  }
  // Still open to replies.
  await comments(b.page).getByRole("textbox", { name: "Reply" }).fill("It was a typo.");
  await comments(b.page).getByRole("button", { name: "Reply", exact: true }).click();
  await expect(threadComments(a.page, 1)).toContainText("It was a typo.", { timeout: 10_000 });
});

/** A moving sheet can measure 43.99998 px for a 44 px control, so hundredths are enough. */
const measured = (length: number | undefined) => Math.round((length ?? 0) * 100) / 100;

test("on a phone, a new comment opens the Comments sheet, with 44 px touch targets", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({
    storageState: SIGNED_IN_STATE,
    viewport: { width: 360, height: 780 },
    reducedMotion: "reduce",
  });
  try {
    const page = await context.newPage();
    const { title, chartPath } = await createChart(context.request);
    await page.goto(chartPath);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await commentOnMarch(page, "Seen on a phone.");
    const sheet = page.getByRole("dialog", { name: "Inspector" });
    await expect(sheet).toBeVisible();
    await expect(thread(page, 1)).toHaveAttribute("aria-expanded", "true");
    const controls = comments(page).locator("button:visible, input:visible");
    const count = await controls.count();
    expect(count).toBeGreaterThan(3);
    for (let index = 0; index < count; index += 1) {
      const box = await controls.nth(index).boundingBox();
      // A checkbox is reached through its label, which is the 44 px row.
      const target =
        (await controls.nth(index).getAttribute("type")) === "checkbox"
          ? await comments(page).locator(".comments-toggle").boundingBox()
          : box;
      expect(measured(target?.height), `control ${index}`).toBeGreaterThanOrEqual(44);
      expect(measured(target?.width), `control ${index}`).toBeGreaterThanOrEqual(44);
    }
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "comments sheet on a phone");
  } finally {
    await context.close();
  }
});
