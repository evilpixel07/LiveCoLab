import { randomBytes } from "node:crypto";
import type { APIRequestContext, BrowserContext, Locator, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test, type TwoContexts } from "./fixtures";

// Version history (V-COL-03-2) in two isolated browser contexts: A is the shared account (an
// admin), B a viewer who joins through an invite link. A preview is seen by its viewer only.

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
      email: `historian-${Date.now()}@example.test`,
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
}

function history(page: Page): Locator {
  return page.getByRole("tabpanel", { name: "History" });
}

function versions(page: Page): Locator {
  return history(page).getByRole("list", { name: "Versions, newest first" }).getByRole("listitem");
}

/** Changes the chart's title as an editor does, and waits until it is saved. */
async function retitle(page: Page, title: string) {
  const field = page.getByRole("textbox", { name: "Chart title" });
  await field.fill(title);
  await field.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
}

async function saveVersion(page: Page, name: string) {
  await history(page).getByRole("textbox", { name: "Version name" }).fill(name);
  await history(page).getByRole("button", { name: "Save version" }).click();
  await expect(history(page).getByText(`Saved “${name}”.`)).toBeVisible();
}

test("a named version appears for both, and a preview changes nothing for the other", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { title, chartPath } = await createChart(a.context.request);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  for (const page of [a.page, b.page]) {
    await page.getByRole("tab", { name: "History" }).click();
    await expect(versions(page)).toHaveCount(1);
    await expect(versions(page).first()).toContainText("The chart as it was created.");
  }
  // Viewers read the history; saving is for editors.
  await expect(history(b.page).getByRole("textbox")).toHaveCount(0);

  const renamed = `${title} renamed`;
  await retitle(a.page, renamed);
  await history(a.page).getByRole("button", { name: "Save version" }).click();
  await expect(history(a.page).getByRole("alert")).toHaveText("Enter a name for this version.");
  await saveVersion(a.page, "Before the review");
  for (const page of [a.page, b.page]) {
    await expect(versions(page)).toHaveCount(2);
    const newest = versions(page).first();
    await expect(newest).toContainText("Version 2: Before the review");
    await expect(newest).toContainText("Named");
    await expect(newest).toContainText(/Saved by \S/);
    await expect(newest.locator("time")).toHaveText(/\d/);
    await expect(newest).toContainText("Changed title.");
  }

  // A zooms the current chart, then previews version 1.
  await a.page.getByRole("button", { name: "Zoom in" }).click();
  await expect(a.page.getByRole("button", { name: "Zoom out" })).toBeEnabled();
  const first = history(a.page).getByRole("button", { name: /^Version 1/ });
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(a.page.getByText("Previewing version 1", { exact: true })).toBeVisible();
  await expect(a.page.getByRole("heading", { level: 2, name: title, exact: true })).toBeVisible();
  await expect(a.page.getByRole("img", { name: /^Bar chart of Visits by Month/ })).toHaveCount(1);
  // Shown as saved, at full range, with nothing to edit.
  await expect(a.page.getByRole("button", { name: "Zoom out" })).toBeDisabled();
  await expect(a.page.getByRole("textbox", { name: "Chart title" })).toBeHidden();
  await expect(a.page.getByRole("combobox", { name: "Chart type" })).toBeHidden();
  await expect(a.page.getByRole("button", { name: "Add row" })).toBeDisabled();
  await expect(a.page.getByText("This dataset comes from a public source")).toHaveCount(0);
  await a.page.getByRole("tab", { name: "Configure" }).click();
  const configure = a.page.getByRole("tabpanel", { name: "Configure" });
  await expect(configure).toContainText("Settings of version 1.");
  for (const field of await configure.getByRole("combobox").all())
    await expect(field).toBeDisabled();
  await a.page.getByRole("tab", { name: "History" }).click();

  // B still sees the current chart, and no sign of A's preview.
  await expect(b.page.getByText("Previewing version")).toHaveCount(0);
  await expect(b.page.getByRole("textbox", { name: "Chart title" })).toHaveValue(renamed);
  await expect(b.page.getByRole("heading", { level: 1, name: renamed })).toBeVisible();

  await expectNoAxeViolations(a.page);
  await a.page.getByRole("button", { name: "Back to current chart" }).click();
  await expect(a.page.getByText("Previewing version")).toHaveCount(0);
  await expect(a.page.getByRole("group", { name: "Current chart" })).toBeFocused();
  await expect(a.page.getByRole("textbox", { name: "Chart title" })).toHaveValue(renamed);
  await expect(first).toHaveAttribute("aria-pressed", "false");
  // A's own zoom is back.
  await expect(a.page.getByRole("button", { name: "Zoom out" })).toBeEnabled();
});

test("a preview keeps the version's data while others go on editing", async ({ twoContexts }) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { title, chartPath } = await createChart(a.context.request);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  await b.page.getByRole("tab", { name: "History" }).click();
  await history(b.page)
    .getByRole("button", { name: /^Version 1/ })
    .click();
  await expect(b.page.getByText("Previewing version 1", { exact: true })).toBeVisible();

  const renamed = `${title} live`;
  await retitle(a.page, renamed);
  // The header names the current chart; the preview stays as it was saved.
  await expect(b.page.getByRole("heading", { level: 1, name: renamed })).toBeVisible();
  await expect(b.page.getByRole("heading", { level: 2, name: title, exact: true })).toBeVisible();
  await b.page.getByRole("button", { name: "Back to current chart" }).click();
  await expect(b.page.getByRole("textbox", { name: "Chart title" })).toHaveValue(renamed);
});

test("on a phone, choosing a version closes the list and shows the preview", async ({
  twoContexts,
}, testInfo) => {
  await signIn(twoContexts);
  const { page, context } = twoContexts.a;
  const { title, chartPath } = await createChart(context.request);
  await openChart(page, chartPath, title);
  await page.getByRole("tab", { name: "History" }).click();
  await saveVersion(page, "For the phone");
  await history(page)
    .getByRole("button", { name: /^Version 2/ })
    .click();
  await expect(page.getByText("Previewing version 2: For the phone")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("history-desktop.png") });
  await page.getByRole("button", { name: "Back to current chart" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "History", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Inspector" });
  await expect(versions(page)).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath("history-phone-list.png") });
  await sheet.getByRole("button", { name: /^Version 1/ }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByText("Previewing version 1", { exact: true })).toBeInViewport();
  await expect(page.getByRole("button", { name: "Back to current chart" })).toBeInViewport({
    ratio: 1,
  });
  await page.screenshot({ path: testInfo.outputPath("history-phone.png") });
});
