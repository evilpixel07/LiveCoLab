import { randomBytes } from "node:crypto";
import type { APIRequestContext, BrowserContext, Locator, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test, type TwoContexts } from "./fixtures";

// Restoring a version (V-COL-04-1 to V-COL-04-3) in two isolated browser contexts: A is the shared
// account (an admin), B an editor who joins through an invite link.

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
      role: "editor",
    });
    expect(invite.status()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    const registered = await post(contextB.request, "/api/auth/register", {
      email: `restorer-${Date.now()}@example.test`,
      displayName: "Editor Ed",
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

const MARCH = { name: "Visits, March" };

/** Previews a version, reads the confirmation, and restores it. */
async function restore(page: Page, number: number, says: (string | RegExp)[] = []) {
  await page.getByRole("tab", { name: "History" }).click();
  await history(page)
    .getByRole("button", { name: new RegExp(`^Version ${number}\\b`) })
    .click();
  await expect(page.getByText(`Previewing version ${number}`)).toBeVisible();
  await expectNoAxeViolations(page);
  await page.getByRole("button", { name: "Restore this version" }).click();
  const dialog = page.getByRole("alertdialog", { name: `Restore version ${number}?` });
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  for (const text of says) await expect(dialog).toContainText(text);
  await expectNoAxeViolations(page, { contrastDecided: false });
  await dialog.getByRole("button", { name: "Restore for everyone" }).click();
  await expect(page.getByText("Previewing version")).toHaveCount(0);
}

const titleField = (page: Page) => page.getByRole("textbox", { name: "Chart title" });

test("a restore reaches everyone live, with a notice, and keeps the history", async ({
  twoContexts,
}, testInfo) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { title, chartPath } = await createChart(a.context.request);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  await retitle(a.page, `${title} changed`);
  // Cancelling changes nothing.
  await a.page.getByRole("tab", { name: "History" }).click();
  await history(a.page)
    .getByRole("button", { name: /^Version 1/ })
    .click();
  await a.page.getByRole("button", { name: "Restore this version" }).click();
  await a.page.screenshot({ path: testInfo.outputPath("restore-dialog.png") });
  await a.page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
  await expect(titleField(b.page)).toHaveValue(`${title} changed`);
  await a.page.getByRole("button", { name: "Back to current chart" }).click();

  // B is previewing when it happens: the notice shows, and the preview stays.
  await b.page.getByRole("tab", { name: "History" }).click();
  await history(b.page)
    .getByRole("button", { name: /^Version 1/ })
    .click();
  await expect(b.page.getByText("Previewing version 1", { exact: true })).toBeVisible();
  await restore(a.page, 1, ["Everyone will see that version’s title, settings, and data."]);
  for (const page of [a.page, b.page]) {
    await expect(page.getByText(/^\S.* restored version 1\.$/)).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
    await expect(versions(page)).toHaveCount(3);
    await expect(versions(page).first()).toContainText("Version 3: Restored version 1");
    await expect(versions(page).nth(1)).toContainText("Before restore");
  }
  await expect(b.page.getByText("Previewing version 1", { exact: true })).toBeVisible();
  await b.page.screenshot({ path: testInfo.outputPath("restore-other.png") });
  await b.page.getByRole("button", { name: "Back to current chart" }).click();
  await expect(titleField(b.page)).toHaveValue(title);
  await b.page.getByRole("button", { name: "Dismiss notice" }).click();
  await expect(b.page.getByText(/restored version 1\./)).toHaveCount(0);
  // The restored chart can be edited at once.
  await retitle(b.page, `${title} again`);
  await expect(titleField(a.page)).toHaveValue(`${title} again`);
});

test("an edit made offline before a restore is discarded with a notice", async ({
  twoContexts,
}) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { title, chartPath } = await createChart(a.context.request);
  await Promise.all([openChart(a.page, chartPath, title), openChart(b.page, chartPath, title)]);
  await retitle(a.page, `${title} changed`);
  await expect(titleField(b.page)).toHaveValue(`${title} changed`);
  await b.context.setOffline(true);
  await expect(b.page.getByText("Reconnecting")).toBeVisible();
  await titleField(b.page).fill(`${title} offline`);
  await titleField(b.page).press("Enter");
  await expect(b.page.getByRole("heading", { level: 1, name: `${title} offline` })).toBeVisible();
  await restore(a.page, 1);
  await b.context.setOffline(false);
  await expect(
    b.page.getByText("Couldn’t save the title: the chart was restored to an earlier version."),
  ).toBeVisible();
  for (const page of [a.page, b.page]) await expect(titleField(page)).toHaveValue(title);
});

test("restoring data other charts use makes a copy and names those charts", async ({
  twoContexts,
}, testInfo) => {
  await signIn(twoContexts);
  const { a, b } = twoContexts;
  const { title, chartPath } = await createChart(a.context.request);
  const chartsPath = `/api/workspaces/${workspaceId()}/charts`;
  const listed = (await (await a.context.request.get(chartsPath)).json()) as {
    charts: { title: string; dataset: { id: string } }[];
  };
  const datasetId = listed.charts.find((chart) => chart.title === title)?.dataset.id;
  const otherTitle = `${title} other`;
  const made = await post(a.context.request, chartsPath, {
    type: "bar",
    title: otherTitle,
    datasetId,
  });
  expect(made.status()).toBe(201);
  const other = (await made.json()) as { chart: { id: string } };
  await openChart(a.page, chartPath, title);
  await b.page.goto(`${sharedWorkspacePath()}/c/${other.chart.id}`);
  await expect(titleField(b.page)).toHaveValue(otherTitle);
  const march = (page: Page) => page.getByRole("textbox", MARCH);
  await march(a.page).fill("999");
  await march(a.page).press("Enter");
  await expect(march(b.page)).toHaveValue("999");
  await restore(a.page, 1, ["the older data goes into a copy for this chart", `“${otherTitle}”`]);
  await expect(march(a.page)).toHaveValue("170");
  await expect(a.page.getByText("Sample data (version 1)").first()).toBeVisible();
  await expect(march(b.page)).toHaveValue("999");
  await expect(b.page.getByText(/restored version/)).toHaveCount(0);

  await a.page.setViewportSize({ width: 390, height: 844 });
  await a.page.getByRole("button", { name: "History", exact: true }).click();
  await a.page
    .getByRole("dialog")
    .getByRole("button", { name: /^Version 2/ })
    .click();
  await expect(a.page.getByRole("button", { name: "Restore this version" })).toBeInViewport();
  await a.page.screenshot({ path: testInfo.outputPath("restore-phone.png") });
});
