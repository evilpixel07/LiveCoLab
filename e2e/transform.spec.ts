import { randomBytes } from "node:crypto";
import type {
  APIRequestContext,
  Browser,
  BrowserContext,
  Locator,
  Page,
  TestInfo,
} from "@playwright/test";
import { expectNoAxeViolations, expectVisibleFocusRing } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Filter, sort, and transformation controls on the Datasets screen (V-DATA-08-1, V-DATA-09-1,
// V-DATA-10-1, V-DATA-10-2, V-UX-01-1). An editor adds each kind of step in the dataset view;
// each is saved at once, and a viewer with a chart on the dataset open sees the steps as chips
// and the chart's rows change live. Refused expressions get an inline error and save nothing.

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

async function csrf(request: APIRequestContext) {
  const response = await request.get("/api/auth/csrf");
  return ((await response.json()) as { token: string }).token;
}

async function post(request: APIRequestContext, path: string, data: object) {
  return request.post(path, { headers: { "x-csrf-token": await csrf(request) }, data });
}

function workspaceId(): string {
  return sharedWorkspacePath().split("/").at(-1) ?? "";
}

/** A new member of the shared workspace with `role`, invited by the shared admin account. */
async function newMember(browser: Browser, role: "editor" | "viewer"): Promise<StorageState> {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const member = await browser.newContext();
  try {
    const invite = await post(admin.request, `/api/workspaces/${workspaceId()}/invites`, { role });
    expect(invite.status()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    const registered = await post(member.request, "/api/auth/register", {
      email: `steps-${role}-${randomBytes(6).toString("hex")}@example.test`,
      displayName: `Steps ${role}`,
      password: randomBytes(16).toString("base64url"),
    });
    expect(registered.status()).toBe(201);
    expect((await post(member.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
    return await member.storageState();
  } finally {
    await Promise.all([admin.close(), member.close()]);
  }
}

const SALES = [
  "Region,Revenue,Day",
  "North,100,2024-01-03",
  "South,80,2024-01-20",
  "North,50,2024-02-05",
  "East,70,2024-02-10",
  "North,30,2024-02-28",
  "South,20,2024-03-01",
].join("\n");

/** Imports the sales CSV as a new dataset and creates a chart on it; returns both. */
async function salesChart(request: APIRequestContext, name: string) {
  const upload = await request.post(`/api/workspaces/${workspaceId()}/datasets/uploads`, {
    headers: { "x-csrf-token": await csrf(request) },
    multipart: { file: { name: `${name}.csv`, mimeType: "text/csv", buffer: Buffer.from(SALES) } },
  });
  expect(upload.status()).toBe(201);
  const { upload: preview } = (await upload.json()) as {
    upload: { id: string; columns: { type: string }[] };
  };
  expect(preview.columns.map(({ type }) => type)).toEqual(["string", "number", "date"]);
  const confirmed = await post(request, `/api/uploads/${preview.id}/confirm`, {
    columns: preview.columns.map(({ type }) => ({ type })),
  });
  expect(confirmed.ok()).toBe(true);
  const { dataset } = (await confirmed.json()) as { dataset: { id: string } };
  const created = await post(request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    datasetId: dataset.id,
  });
  expect(created.status()).toBe(201);
  const { chart } = (await created.json()) as { chart: { id: string } };
  return { datasetId: dataset.id, chartPath: `${sharedWorkspacePath()}/c/${chart.id}` };
}

/** The values of one column of a viewer's read-only grid, top to bottom. */
function gridColumn(page: Page, column: string) {
  return page
    .getByRole("region", { name: /rows$/ })
    .getByRole("textbox", { name: new RegExp(`^${column}, `) });
}

async function values(cells: Locator): Promise<string[]> {
  return cells.evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
}

/** The values of one column of the dataset preview, top to bottom. */
async function previewColumn(page: Page, column: string): Promise<string[]> {
  const table = page.getByRole("table", { name: "Rows after the steps" });
  const headers = await table.getByRole("columnheader").allTextContents();
  const index = headers.indexOf(column);
  expect(index, `preview column ${column}`).toBeGreaterThanOrEqual(0);
  return table.locator(`tbody tr td:nth-child(${index + 1})`).allTextContents();
}

function stepPanel(page: Page) {
  return page.getByRole("region", { name: "Add a step" });
}

async function chooseStep(page: Page, label: string) {
  await stepPanel(page).getByLabel("Step", { exact: true }).selectOption({ label });
}

async function addStep(page: Page) {
  await stepPanel(page).getByRole("button", { name: "Add step" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("filter, sort, computed, date bucket, and group-by steps appear live for a collaborator", async ({
  browser,
}, testInfo) => {
  const [editorState, viewerState] = await Promise.all([
    newMember(browser, "editor"),
    newMember(browser, "viewer"),
  ]);
  const editor = await browser.newContext({ storageState: editorState });
  const viewer = await browser.newContext({ storageState: viewerState });
  try {
    const name = `Sales ${randomBytes(3).toString("hex")}`;
    const { chartPath } = await salesChart(editor.request, name);

    // B, a viewer, watches a chart on the dataset.
    const b = await viewer.newPage();
    await b.goto(chartPath);
    await expect(gridColumn(b, "Revenue")).toHaveCount(6);
    const bSteps = b.getByRole("list", { name: "Dataset steps" });

    // A opens the dataset from the Datasets screen.
    const a = await editor.newPage();
    await a.goto(`${sharedWorkspacePath()}/datasets`);
    await a.getByRole("link", { name, exact: true }).click();
    await expect(a.getByRole("heading", { level: 2, name })).toBeVisible();
    await expect(a.getByText("6 rows", { exact: true })).toBeVisible();
    await expect(
      a.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Datasets" }),
    ).toHaveAttribute("aria-current", "page");

    // Filter: Region equals North.
    await stepPanel(a).getByLabel("Column", { exact: true }).selectOption({ label: "Region" });
    await stepPanel(a).getByLabel("Value", { exact: true }).fill("North");
    await addStep(a);
    const aSteps = a.getByRole("list", { name: "Data steps" });
    await expect(aSteps.getByRole("listitem")).toHaveText([/1\. Filter\s*Region is “North”/]);
    expect(await previewColumn(a, "Revenue")).toEqual(["100", "50", "30"]);
    await expect(bSteps.getByRole("listitem")).toHaveText([/Region is “North”/]);
    await expect(gridColumn(b, "Revenue")).toHaveCount(3);

    // Sort: Revenue ascending.
    await chooseStep(a, "Sort");
    await stepPanel(a).getByLabel("Sort by").selectOption({ label: "Revenue" });
    await addStep(a);
    expect(await previewColumn(a, "Revenue")).toEqual(["30", "50", "100"]);
    await expect(bSteps.getByRole("listitem").nth(1)).toHaveText(/2\. Sort\s*Revenue ascending/);
    await expect.poll(() => values(gridColumn(b, "Revenue"))).toEqual(["30", "50", "100"]);

    // Computed column: refused expressions get an inline error and save nothing.
    await chooseStep(a, "Computed column");
    const expression = stepPanel(a).getByLabel("Expression");
    await stepPanel(a).getByLabel("Column name").fill("Gross");
    for (const [text, message] of [
      ['constructor.constructor("x")()', /“\.” is not allowed\..*\(character 12\)$/],
      ["process.exit()", /“\.” is not allowed\..*\(character 8\)$/],
      ["unknown_col + 1", /^There is no column named “unknown_col”\. \(character 1\)$/],
      ["alert(1)", /^alert\(\) is not an allowed function\./],
    ] as const) {
      await expression.fill(text);
      await stepPanel(a).getByRole("button", { name: "Add step" }).click();
      await expect(stepPanel(a).getByRole("alert")).toHaveText(message);
      await expect(expression).toHaveAttribute("aria-invalid", "true");
    }
    await attachScreenshot(a, testInfo, "refused expression");
    await expect(aSteps.getByRole("listitem")).toHaveCount(2);
    await expression.fill("Revenue * 1.2");
    await addStep(a);
    expect(await previewColumn(a, "Gross")).toEqual(["36", "60", "120"]);
    await expect(bSteps.getByRole("listitem").nth(2)).toHaveText(/Gross = Revenue \* 1\.2/);
    await expect.poll(() => values(gridColumn(b, "Gross"))).toEqual(["36", "60", "120"]);

    // A filter that matches nothing: no matching rows, with Clear filters.
    await chooseStep(a, "Filter");
    await stepPanel(a).getByLabel("Column", { exact: true }).selectOption({ label: "Region" });
    await stepPanel(a).getByLabel("Value", { exact: true }).fill("Nowhere");
    await addStep(a);
    await expect(a.getByRole("heading", { name: "No matching rows" })).toBeVisible();
    await expect(aSteps.getByRole("listitem")).toHaveCount(4);
    await attachScreenshot(a, testInfo, "no matching rows");
    await a.getByRole("button", { name: "Clear filters" }).click();
    await expect(a.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await expect(aSteps.getByRole("listitem")).toHaveCount(2);
    expect(await previewColumn(a, "Revenue")).toEqual(["20", "30", "50", "70", "80", "100"]);
    await expect(bSteps.getByRole("listitem")).toHaveCount(2);
    await expect(gridColumn(b, "Revenue")).toHaveCount(6);

    // Date bucket by month, then group by the month with the sum of revenue.
    await chooseStep(a, "Date bucket");
    await stepPanel(a).getByLabel("Bucket").selectOption({ label: "Month" });
    await addStep(a);
    await chooseStep(a, "Group by");
    await stepPanel(a).getByRole("checkbox", { name: "Day" }).check();
    await stepPanel(a).getByLabel("Calculation 1").selectOption({ label: "Sum" });
    await stepPanel(a).getByLabel("Of column 1").selectOption({ label: "Revenue" });
    await addStep(a);
    // Sorted by revenue first: March (20) leads, then February (30, 50, 70), then January.
    expect(await previewColumn(a, "Day")).toEqual(["2024-03-01", "2024-02-01", "2024-01-01"]);
    expect(await previewColumn(a, "Sum of Revenue")).toEqual(["20", "150", "180"]);
    await expect(bSteps.getByRole("listitem")).toHaveText([
      /1\. Sort\s*Revenue ascending/,
      /Gross = Revenue \* 1\.2/,
      /Day by month/,
      /4\. Group by\s*Day: Sum of Revenue/,
    ]);
    await expect.poll(() => values(gridColumn(b, "Sum of Revenue"))).toEqual(["20", "150", "180"]);
    await attachScreenshot(a, testInfo, "dataset steps");
    await attachScreenshot(b, testInfo, "collaborator chart");
    await expectNoAxeViolations(a);
    await expectNoAxeViolations(b);

    // Removing a chip, here by keyboard, saves at once for everyone.
    const removeLast = a.getByRole("button", { name: /^Remove step 4:/ });
    await a.getByRole("button", { name: /^Remove step 3:/ }).focus();
    await a.keyboard.press("Tab");
    await expectVisibleFocusRing(removeLast);
    await a.keyboard.press("Enter");
    await expect(a.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await expect(bSteps.getByRole("listitem")).toHaveCount(3);
    await a.getByRole("button", { name: /^Remove step 3:/ }).click();
    await expect(a.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

    // Reset removes every step for everyone, after a confirmation.
    await a.getByRole("button", { name: "Reset steps" }).click();
    await a.getByRole("alertdialog").getByRole("button", { name: "Reset steps" }).click();
    await expect(a.getByText("No steps yet.", { exact: false })).toBeVisible();
    await expect(bSteps).toHaveCount(0);
    await expect
      .poll(() => values(gridColumn(b, "Revenue")))
      .toEqual(["100", "80", "50", "70", "30", "20"]);
  } finally {
    await Promise.all([editor.close(), viewer.close()]);
  }
});

test("a viewer sees the steps without controls; stale and lost saves keep the draft", async ({
  browser,
}) => {
  const [editorState, viewerState] = await Promise.all([
    newMember(browser, "editor"),
    newMember(browser, "viewer"),
  ]);
  const editor = await browser.newContext({ storageState: editorState });
  const viewer = await browser.newContext({ storageState: viewerState });
  try {
    const name = `Sales ${randomBytes(3).toString("hex")}`;
    const { datasetId } = await salesChart(editor.request, name);
    const datasetView = `${sharedWorkspacePath()}/datasets?dataset=${datasetId}`;

    const a = await editor.newPage();
    await a.goto(datasetView);
    await stepPanel(a).getByLabel("Column", { exact: true }).selectOption({ label: "Revenue" });
    await stepPanel(a).getByLabel("Condition").selectOption({ label: "is greater than" });
    await stepPanel(a).getByLabel("Value", { exact: true }).fill("lots");
    await stepPanel(a).getByRole("button", { name: "Add step" }).click();
    await expect(stepPanel(a).getByRole("alert")).toHaveText("Enter a number.");
    await stepPanel(a).getByLabel("Value", { exact: true }).fill("60");
    await addStep(a);
    expect(await previewColumn(a, "Revenue")).toEqual(["100", "80", "70"]);

    const b = await viewer.newPage();
    await b.goto(datasetView);
    await expect(b.getByText("View only")).toBeVisible();
    await expect(b.getByRole("list", { name: "Data steps" })).toHaveText(/Revenue > 60/);
    expect(await previewColumn(b, "Revenue")).toEqual(["100", "80", "70"]);
    await expect(b.getByRole("region", { name: "Add a step" })).toHaveCount(0);
    await expect(b.getByRole("button", { name: /^Remove step/ })).toHaveCount(0);
    await expect(b.getByRole("button", { name: "Reset steps" })).toHaveCount(0);
    await expectNoAxeViolations(b);

    // Someone else saves first; A's next step is kept on screen, unsaved, until A chooses.
    const other = await editor.newPage();
    await other.goto(datasetView);
    await other.getByRole("button", { name: /^Remove step 1:/ }).click();
    await expect(other.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

    await chooseStep(a, "Rename column");
    await stepPanel(a).getByLabel("New name").fill("Amount");
    await stepPanel(a).getByRole("button", { name: "Add step" }).click();
    await expect(a.getByText("Someone saved other steps first.")).toBeVisible();
    await expect(a.getByRole("list", { name: "Data steps" }).getByRole("listitem")).toHaveCount(2);
    await a.getByRole("button", { name: "Save mine instead" }).click();
    await expect(a.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await other.reload();
    await expect(other.getByRole("list", { name: "Data steps" }).getByRole("listitem")).toHaveText([
      /Revenue > 60/,
      /2\. Rename column\s*Region to Amount/,
    ]);

    // A lost answer: the save reaches the server but its response never arrives. Try again
    // gets 409 with exactly these steps, which counts as saved rather than a conflict.
    await a.route(
      "**/pipeline",
      async (route) => {
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
    await chooseStep(a, "Sort");
    await stepPanel(a).getByRole("button", { name: "Add step" }).click();
    await expect(a.getByText("Could not save the steps.")).toBeVisible();
    await a.getByRole("button", { name: "Try again" }).click();
    await expect(a.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await expect(a.getByText("Someone saved other steps first.")).toHaveCount(0);
    await other.reload();
    await expect(other.getByRole("list", { name: "Data steps" }).getByRole("listitem")).toHaveCount(
      3,
    );
  } finally {
    await Promise.all([editor.close(), viewer.close()]);
  }
});
