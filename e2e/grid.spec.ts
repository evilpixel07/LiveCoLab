import { randomBytes } from "node:crypto";
import type { APIRequestContext, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test, type TwoContexts } from "./fixtures";

// The data grid with two charts on one dataset (V-RTV-03-1, V-RTV-03-2): A (the shared admin)
// edits through one chart and B (an invited editor) through another; cell edits, inserts, and
// deletes reach both, rows keep their IDs, and both show the same rows in the same order.

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

let stateA: StorageState;
let stateB: StorageState;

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
      email: `grid-${Date.now()}@example.test`,
      displayName: "Grid editor",
      password: randomBytes(16).toString("base64url"),
    });
    expect(registered.status()).toBe(201);
    expect((await post(contextB.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
    stateA = await contextA.storageState();
    stateB = await contextB.storageState();
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
  }
});

/** A bar chart of new Sample data, and a line chart bound to the same dataset. */
async function twoChartsOnOneDataset(request: APIRequestContext) {
  const charts = `/api/workspaces/${workspaceId()}/charts`;
  const first = await post(request, charts, { type: "bar", title: `Grid ${Date.now()}` });
  expect(first.status()).toBe(201);
  const bar = (await first.json()) as { chart: { id: string; dataset: { id: string } } };
  const second = await post(request, charts, {
    type: "line",
    title: `Grid line ${Date.now()}`,
    datasetId: bar.chart.dataset.id,
  });
  expect(second.status()).toBe(201);
  const line = (await second.json()) as { chart: { id: string } };
  return { barId: bar.chart.id, lineId: line.chart.id };
}

function grid(page: Page) {
  return page.getByRole("region", { name: "Sample data rows" });
}

/** The Month column top to bottom, as the grid shows it. */
async function months(page: Page): Promise<string[]> {
  const fields = grid(page).locator('input[aria-label^="Month, "]');
  return fields.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
}

async function storedRows(request: APIRequestContext, chartId: string) {
  const response = await request.get(`/api/charts/${chartId}`);
  expect(response.ok()).toBe(true);
  const snapshot = (await response.json()) as { rows: { id: string }[] };
  return snapshot.rows.map((row) => row.id);
}

async function saved(page: Page) {
  await expect(page.getByRole("banner").getByRole("status")).toHaveText("Saved");
}

async function commit(page: Page, label: string, text: string) {
  const field = grid(page).getByLabel(label, { exact: true });
  await field.fill(text);
  await field.press("Enter");
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("cell edits, inserts, and deletes through one chart reach another chart on the same dataset", async ({
  twoContexts,
}, testInfo) => {
  const { a, b }: TwoContexts = twoContexts;
  await Promise.all([a.context.addCookies(stateA.cookies), b.context.addCookies(stateB.cookies)]);
  const { barId, lineId } = await twoChartsOnOneDataset(a.context.request);
  await Promise.all([
    a.page.goto(`${sharedWorkspacePath()}/c/${barId}`),
    b.page.goto(`${sharedWorkspacePath()}/c/${lineId}`),
  ]);
  await Promise.all([saved(a.page), saved(b.page)]);
  const original = await storedRows(a.context.request, barId);
  expect(await storedRows(b.context.request, lineId)).toEqual(original);

  // B's line chart starts with no mappings; B maps it in the inspector so it draws.
  const inspectorB = b.page.getByRole("complementary", { name: "Inspector" });
  await inspectorB.getByLabel("X field").selectOption({ label: "Month" });
  await inspectorB.getByLabel("Visits", { exact: true }).check();
  await expect(b.page.getByRole("img", { name: "Line chart of Visits by Month" })).toBeVisible();

  // A cell edit in A's chart reaches B's grid (V-RTV-03-1).
  await commit(a.page, "Visits, March", "200");
  await expect(grid(b.page).getByLabel("Visits, March")).toHaveValue("200");

  // A inserts a row after February and fills it in; B sees it in the same place.
  await grid(a.page).getByRole("button", { name: "Insert a row after February" }).click();
  await commit(a.page, "Month, row 3", "Mid-February");
  await commit(a.page, "Visits, Mid-February", "150");
  const withInsert = ["January", "February", "Mid-February", "March", "April"];
  await expect.poll(() => months(b.page)).toEqual(withInsert);
  await expect(grid(b.page).getByLabel("Visits, Mid-February")).toHaveValue("150");

  // B adds a row at the end; A sees it last.
  await b.page.getByRole("button", { name: "Add row" }).click();
  await commit(b.page, "Month, row 6", "May");
  await expect.poll(() => months(a.page)).toEqual([...withInsert, "May"]);

  // A deletes March after confirming; Cancel first keeps it.
  await grid(a.page).getByRole("button", { name: "Delete March" }).click();
  const dialog = a.page.getByRole("alertdialog", { name: "Delete this row?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expectNoAxeViolations(a.page);
  await attachScreenshot(a.page, testInfo, "delete confirmation");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  expect(await months(a.page)).toContain("March");
  await grid(a.page).getByRole("button", { name: "Delete March" }).click();
  await dialog.getByRole("button", { name: "Delete row" }).click();
  const final = ["January", "February", "Mid-February", "April", "May"];
  await expect.poll(() => months(b.page)).toEqual(final);
  await expect.poll(() => months(a.page)).toEqual(final);
  await Promise.all([saved(a.page), saved(b.page)]);

  // Stored: both charts read the same rows in the same order, and the original rows kept
  // their IDs (V-RTV-03-2).
  const barRows = await storedRows(a.context.request, barId);
  expect(await storedRows(b.context.request, lineId)).toEqual(barRows);
  expect(barRows).toHaveLength(5);
  const [jan, feb, march, apr] = original;
  expect(barRows).toEqual([jan, feb, expect.any(String), apr, expect.any(String)]);
  expect(barRows).not.toContain(march);
  await expectNoAxeViolations(b.page);
  await attachScreenshot(b.page, testInfo, "grid in B after edits");
});
