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

/** Imports the sales CSV (or `csv`) as a new dataset and creates a chart on it; returns both. */
async function salesChart(request: APIRequestContext, name: string, csv = SALES) {
  const upload = await request.post(`/api/workspaces/${workspaceId()}/datasets/uploads`, {
    headers: { "x-csrf-token": await csrf(request) },
    multipart: { file: { name: `${name}.csv`, mimeType: "text/csv", buffer: Buffer.from(csv) } },
  });
  expect(upload.status()).toBe(201);
  const { upload: preview } = (await upload.json()) as {
    upload: { id: string; columns: { type: string }[] };
  };
  expect(preview.columns.map(({ type }) => type).slice(0, 2)).toEqual(["string", "number"]);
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

test("a viewer sees the steps without controls; conflicts show the saved steps and keep the draft", async ({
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

    // Someone else saves first. A's next step stays on screen, unsaved, and the steps saved
    // for everyone now are shown before A chooses.
    const other = await editor.newPage();
    await other.goto(datasetView);
    const otherSteps = other.getByRole("list", { name: "Data steps" }).getByRole("listitem");
    await other.getByRole("button", { name: /^Remove step 1:/ }).click();
    await expect(other.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

    const mine = a.getByRole("list", { name: "Data steps" }).getByRole("listitem");
    const conflict = a.getByRole("region", { name: "Someone saved other steps first" });
    await chooseStep(a, "Rename column");
    await stepPanel(a).getByLabel("Column", { exact: true }).selectOption({ label: "Revenue" });
    await stepPanel(a).getByLabel("New name").fill("Amount");
    await stepPanel(a).getByRole("button", { name: "Add step" }).click();
    await expect(conflict.getByRole("alert")).toHaveText(
      "Your 2 steps above are not saved. These are the steps saved for everyone now:",
    );
    await expect(conflict.getByText("No steps are saved now")).toBeVisible();
    await expect(conflict).toContainText(
      "Replacing saves your 2 steps for everyone in place of no saved steps.",
    );
    await expect(mine).toHaveText([/Revenue > 60/, /2\. Rename column\s*Revenue to Amount/]);
    await expectNoAxeViolations(a);

    // While A reviews, the other editor saves again. Replacing was against the version A
    // reviewed, so it is another conflict, now showing the newer saved step.
    await stepPanel(other).getByLabel("Column", { exact: true }).selectOption({ label: "Region" });
    await stepPanel(other).getByLabel("Value", { exact: true }).fill("North");
    await addStep(other);
    await conflict.getByRole("button", { name: "Replace the shared steps with mine" }).click();
    await expect(
      conflict.getByRole("list", { name: "Latest saved steps" }).getByRole("listitem"),
    ).toHaveText([/Region is “North”/]);
    await expect(conflict).toContainText("in place of this saved step.");
    await expect(mine).toHaveCount(2);
    await attachScreenshot(a, testInfo, "second conflict");
    await conflict.getByRole("button", { name: "Replace the shared steps with mine" }).click();
    await expect(a.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await expect(conflict).toHaveCount(0);
    await other.reload();
    await expect(otherSteps).toHaveText([/Revenue > 60/, /2\. Rename column\s*Revenue to Amount/]);

    // Keeping the saved steps drops A's unsaved step and sends nothing.
    await chooseStep(other, "Date bucket");
    await addStep(other);
    let puts = 0;
    a.on("request", (request) => {
      if (request.method() === "PUT") puts += 1;
    });
    await chooseStep(a, "Filter");
    await stepPanel(a).getByLabel("Value", { exact: true }).fill("x");
    await stepPanel(a).getByRole("button", { name: "Add step" }).click();
    await expect(conflict).toBeVisible();
    await expect(mine).toHaveCount(3);
    await conflict.getByRole("button", { name: "Keep the saved steps" }).click();
    await expect(mine).toHaveText([/Revenue > 60/, /Revenue to Amount/, /Day by week/]);
    expect(puts).toBe(1);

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
    await chooseStep(a, "Computed column");
    await stepPanel(a).getByLabel("Column name").fill("Double");
    await stepPanel(a).getByLabel("Expression").fill("Amount * 2");
    await stepPanel(a).getByRole("button", { name: "Add step" }).click();
    await expect(a.getByText("Could not save the steps.")).toBeVisible();
    await a.getByRole("button", { name: "Try again" }).click();
    await expect(a.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    await expect(conflict).toHaveCount(0);
    await other.reload();
    await expect(otherSteps).toHaveText([
      /Revenue > 60/,
      /Revenue to Amount/,
      /Day by week/,
      /4\. Computed column\s*Double = Amount \* 2/,
    ]);

    // The computed column names the renamed column, so the rename cannot be removed before it.
    await a.getByRole("button", { name: /^Remove step 2:/ }).click();
    await expect(a.getByRole("alert").filter({ hasText: "can’t be removed" })).toHaveText(
      "Step 2 (Rename column: Revenue to Amount) can’t be removed while step 4 (Computed column: Double = Amount * 2) depends on it. Remove step 4 first. Steps can’t be edited or reordered: to change one, remove it and add it again, which puts it at the end.",
    );
    await expect(mine).toHaveCount(4);
  } finally {
    await Promise.all([editor.close(), viewer.close()]);
  }
});

const REGIONS = ["North", "South", "East", "West", "Central"];
const CHANNELS = ["Web", "Store", "Partner"];

/**
 * A representative large dataset: 50,000 rows (the import limit) of six columns, about 2.4 MB
 * of CSV. Every fifth row is North, so a North filter keeps 10,000.
 */
function largeSales(): { csv: string; northRevenue: number[]; northProducts: number } {
  const lines = ["Region,Revenue,Product,Channel,Units,Day"];
  const northRevenue: number[] = [];
  const northProducts = new Set<string>();
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < 50_000; i += 1) {
    const region = REGIONS[i % REGIONS.length] ?? "";
    const revenue = ((i * 37) % 10_000) / 100 + 1;
    const product = `P${String(((i * 7) % 20) + 1).padStart(2, "0")}`;
    const day = new Date(start + (i % 366) * 86_400_000).toISOString().slice(0, 10);
    lines.push(
      `${region},${revenue},${product},${CHANNELS[i % 3] ?? ""},${((i * 13) % 50) + 1},${day}`,
    );
    if (region === "North") {
      northRevenue.push(revenue);
      northProducts.add(product);
    }
  }
  return { csv: lines.join("\n"), northRevenue, northProducts: northProducts.size };
}

interface Timing {
  ms: number;
  longestTaskMs: number;
  blockingMs: number;
}

/** Main-thread long tasks (over 50 ms) since the last call, gathered by an init script. */
async function longTasks(page: Page): Promise<{ longestTaskMs: number; blockingMs: number }> {
  const tasks = await page.evaluate(() => {
    const store = window as unknown as { __longTasks: number[] };
    return store.__longTasks.splice(0);
  });
  return {
    longestTaskMs: Math.round(Math.max(0, ...tasks)),
    blockingMs: Math.round(tasks.reduce((sum, duration) => sum + Math.max(0, duration - 50), 0)),
  };
}

async function timed(page: Page, action: () => Promise<void>): Promise<Timing> {
  await longTasks(page);
  const started = performance.now();
  await action();
  const ms = Math.round(performance.now() - started);
  return { ms, ...(await longTasks(page)) };
}

test("a 50,000-row dataset previews after the steps run on every row, reloading if it changes mid-load", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const editorState = await newMember(browser, "editor");
  const editor = await browser.newContext({ storageState: editorState });
  try {
    const { csv, northRevenue, northProducts } = largeSales();
    const name = `Large sales ${randomBytes(3).toString("hex")}`;
    const importStarted = performance.now();
    const { datasetId } = await salesChart(editor.request, name, csv);
    const importMs = Math.round(performance.now() - importStarted);
    const meta = (await (await editor.request.get(`/api/datasets/${datasetId}`)).json()) as {
      dataset: { rowCount: number; columns: { id: string; name: string }[] };
    };
    expect(meta.dataset.rowCount).toBe(50_000);
    const region = meta.dataset.columns.find((column) => column.name === "Region")?.id ?? "";
    const datasetView = `${sharedWorkspacePath()}/datasets?dataset=${datasetId}`;

    const page = await editor.newPage();
    await page.addInitScript(() => {
      const store = window as unknown as { __longTasks: number[] };
      store.__longTasks = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) store.__longTasks.push(entry.duration);
      }).observe({ type: "longtask", buffered: true });
    });
    const caption = page.getByText(/^Showing the first 100 of [\d,]+ rows$/);

    // While the third page of rows is in flight, another editor saves a filter, which advances
    // the dataset's revision. The partial load is dropped and everything is read again.
    const metaReads: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === `/api/datasets/${datasetId}`) metaReads.push("meta");
    });
    let pages = 0;
    await page.route(`**/api/datasets/${datasetId}/rows?*`, async (route) => {
      pages += 1;
      if (pages === 3) {
        const saved = await editor.request.put(`/api/datasets/${datasetId}/pipeline`, {
          headers: { "x-csrf-token": await csrf(editor.request) },
          data: {
            steps: [
              {
                type: "filter",
                id: "20000000-0000-4000-8000-000000000001",
                condition: { columnId: region, op: "eq", value: "North" },
              },
            ],
            basePipelineVersion: 0,
          },
        });
        expect(saved.status()).toBe(200);
      }
      await route.continue();
    });
    await page.goto(datasetView);
    await expect(caption).toHaveText("Showing the first 100 of 10,000 rows", { timeout: 60_000 });
    await expect(page.getByRole("list", { name: "Data steps" })).toHaveText(/Region is “North”/);
    expect(metaReads).toHaveLength(2);
    // Two pages of the first read, the refused third, then all 50 again at the new revision.
    expect(pages).toBe(53);
    expect(new Set(await previewColumn(page, "Region"))).toEqual(new Set(["North"]));
    await page.unrouteAll({ behavior: "wait" });

    // The long-task observer works here: a deliberate 120 ms block is recorded. It runs from a
    // timer, as the page's own work does; Chromium does not count script run through
    // `page.evaluate` as a page task.
    await page.evaluate(() => {
      setTimeout(() => {
        const until = performance.now() + 120;
        while (performance.now() < until) {
          // Busy on purpose.
        }
      }, 0);
    });
    await expect
      .poll(async () => (await longTasks(page)).longestTaskMs)
      .toBeGreaterThanOrEqual(100);

    // A clean load: 50 pages at one revision, then the steps over all 50,000 rows.
    const load = await timed(page, async () => {
      await page.reload();
      await expect(caption).toHaveText("Showing the first 100 of 10,000 rows", { timeout: 60_000 });
    });

    // Sorting all 10,000 North rows by revenue, descending.
    const sort = await timed(page, async () => {
      await chooseStep(page, "Sort");
      await stepPanel(page).getByLabel("Sort by").selectOption({ label: "Revenue" });
      await stepPanel(page).getByLabel("Order 1").selectOption({ label: "Descending" });
      await addStep(page);
      const top = [...northRevenue]
        .sort((x, y) => y - x)
        .slice(0, 3)
        .map(String);
      await expect
        .poll(async () => (await previewColumn(page, "Revenue")).slice(0, 3))
        .toEqual(top);
    });

    // A computed column on every row, then a group-by of the 10,000 rows by product.
    const computed = await timed(page, async () => {
      await chooseStep(page, "Computed column");
      await stepPanel(page).getByLabel("Column name").fill("Gross");
      await stepPanel(page).getByLabel("Expression").fill("round(Revenue * Units * 1.2, 2)");
      await addStep(page);
      await expect(page.getByRole("columnheader", { name: "Gross" })).toBeVisible();
    });
    const group = await timed(page, async () => {
      await chooseStep(page, "Group by");
      await stepPanel(page).getByRole("checkbox", { name: "Product" }).check();
      await stepPanel(page).getByLabel("Calculation 1").selectOption({ label: "Sum" });
      await stepPanel(page).getByLabel("Of column 1").selectOption({ label: "Gross" });
      await addStep(page);
      await expect(page.getByText(`${northProducts} rows`, { exact: true })).toBeVisible();
    });

    const results = { importMs, load, sort, computed, group };
    console.log(`50,000-row preview timings: ${JSON.stringify(results)}`);
    testInfo.annotations.push({ type: "timings", description: JSON.stringify(results) });
    // Generous ceilings, to catch a regression rather than to benchmark this machine.
    expect(load.ms).toBeLessThan(15_000);
    for (const step of [sort, computed, group]) expect(step.ms).toBeLessThan(5_000);
  } finally {
    await editor.close();
  }
});
