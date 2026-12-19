import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, Browser, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations, expectVisibleFocusRing } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test, type TwoContexts } from "./fixtures";

// The Datasets screen and import wizard (V-DATA-01-1, V-DATA-02-1, V-DATA-03-1, V-DATA-04-3,
// V-UX-01-1): CSV, JSON, and Excel imports, a partial import after confirming lost values, a
// rejected import whose Retry keeps the file type, sheet, and type choices, and Replace data
// that a collaborator sees live, including a replace that was stale when confirmed.

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

const fixtures = (name: string) =>
  fileURLToPath(new URL(`../apps/server/src/import/fixtures/${name}`, import.meta.url));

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

/**
 * A new editor of the shared workspace. Uploads are rate limited per user (10 at once), so each
 * test uploads as its own editor.
 */
async function newEditor(browser: Browser): Promise<StorageState> {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const editor = await browser.newContext();
  try {
    const invite = await post(admin.request, `/api/workspaces/${workspaceId()}/invites`, {
      role: "editor",
    });
    expect(invite.status()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    const registered = await post(editor.request, "/api/auth/register", {
      email: `import-${randomBytes(6).toString("hex")}@example.test`,
      displayName: "Import editor",
      password: randomBytes(16).toString("base64url"),
    });
    expect(registered.status()).toBe(201);
    expect((await post(editor.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
    return await editor.storageState();
  } finally {
    await Promise.all([admin.close(), editor.close()]);
  }
}

/** Uploads `text` as a CSV and confirms it as suggested: a new dataset, or Replace data. */
async function importCsv(
  request: APIRequestContext,
  fileName: string,
  text: string,
  replace?: { id: string; revision: number },
) {
  const upload = await request.post(`/api/workspaces/${workspaceId()}/datasets/uploads`, {
    headers: { "x-csrf-token": await csrf(request) },
    multipart: { file: { name: fileName, mimeType: "text/csv", buffer: Buffer.from(text) } },
  });
  expect(upload.status()).toBe(201);
  const { upload: preview } = (await upload.json()) as {
    upload: { id: string; columns: { type: string }[] };
  };
  const confirmed = await post(request, `/api/uploads/${preview.id}/confirm`, {
    columns: preview.columns.map(({ type }) => ({ type })),
    ...(replace === undefined
      ? {}
      : { replaceDatasetId: replace.id, expectedDatasetRevision: replace.revision }),
  });
  expect(confirmed.ok()).toBe(true);
  return ((await confirmed.json()) as { dataset: { id: string; name: string } }).dataset;
}

async function openDatasets(page: Page) {
  await page.goto(`${sharedWorkspacePath()}/datasets`);
  await expect(page.getByRole("heading", { level: 1, name: "Datasets" })).toBeVisible();
}

function wizard(page: Page) {
  return page.getByRole("region", { name: /^(Import data|Replace data of)/ });
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("imports CSV, JSON, and Excel files into datasets and charts one", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({ storageState: await newEditor(browser) });
  const page = await context.newPage();
  try {
    await openDatasets(page);
    const stamp = Date.now();

    // CSV: suggested types, a name, and the result.
    await page.getByRole("button", { name: "Import data" }).click();
    const csv = wizard(page);
    await expect(csv.getByRole("radio", { name: /File/ })).toBeChecked();
    await expect(csv.getByRole("radio", { name: /Public API/ })).not.toBeChecked();
    await csv.getByLabel("File", { exact: true }).setInputFiles(fixtures("valid.csv"));
    await expect(csv.getByText("valid.csv")).toBeVisible();
    await expect(csv.getByLabel("Type of visits")).toHaveValue("number");
    await expect(csv.getByLabel("Type of active")).toHaveValue("boolean");
    await expect(csv.getByLabel("Type of date")).toHaveValue("date");
    await csv.getByLabel("Dataset name").fill(`Visits ${stamp}`);
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "csv preview");
    await csv.getByRole("button", { name: /^Import [\d,]+ rows$/ }).click();
    await expect(csv.getByRole("heading", { name: "Import succeeded" })).toBeFocused();
    await expect(csv).toContainText(`in “Visits ${stamp}”`);
    await expectNoAxeViolations(page);
    await csv.getByRole("button", { name: "Back to datasets" }).click();
    const row = page.getByRole("row", { name: new RegExp(`Visits ${stamp}`) });
    await expect(row.getByRole("cell").first()).toHaveText("Uploaded file");

    // JSON.
    await page.getByRole("button", { name: "Import data" }).click();
    await wizard(page).getByLabel("File type").selectOption("json");
    await wizard(page).getByLabel("File", { exact: true }).setInputFiles(fixtures("rows.json"));
    await expect(wizard(page).getByLabel("Type of population")).toHaveValue("number");
    await wizard(page).getByLabel("Dataset name").fill(`Cities ${stamp}`);
    await wizard(page).getByRole("button", { name: "Import 3 rows" }).click();
    await expect(wizard(page).getByRole("heading", { name: "Import succeeded" })).toBeVisible();
    await wizard(page).getByRole("button", { name: "Back to datasets" }).click();
    await expect(page.getByRole("row", { name: new RegExp(`Cities ${stamp}`) })).toContainText("3");

    // Excel: the second sheet, then a chart of it.
    await page.getByRole("button", { name: "Import data" }).click();
    await wizard(page).getByLabel("File type").selectOption("excel");
    await wizard(page).getByLabel("File", { exact: true }).setInputFiles(fixtures("book.xlsx"));
    const sheet = wizard(page).getByLabel("Sheet");
    await expect(sheet).toHaveValue("Sales");
    await expect(wizard(page)).toContainText("come from formulas");
    await sheet.selectOption("Notes");
    await expect(wizard(page).getByRole("cell", { name: "Budget" })).toBeVisible();
    await wizard(page).getByLabel("Dataset name").fill(`Notes ${stamp}`);
    await wizard(page).getByRole("button", { name: "Import 2 rows" }).click();
    await expect(wizard(page).getByRole("heading", { name: "Import succeeded" })).toBeVisible();
    await wizard(page).getByRole("button", { name: "Create chart" }).click();
    await expect(page).toHaveURL(/\/c\/[0-9a-f-]+$/);
    await expect(page.getByRole("region", { name: `Notes ${stamp} rows` })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("confirms values that would be lost, then imports as partial", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({ storageState: await newEditor(browser) });
  const page = await context.newPage();
  try {
    await openDatasets(page);
    await page.getByRole("button", { name: "Import data" }).click();
    const panel = wizard(page);
    await panel.getByLabel("File", { exact: true }).setInputFiles(fixtures("bad-types.csv"));

    // The row that would lose a value says so, and the note follows the type choice.
    await expect(panel.getByLabel("Type of amount")).toHaveValue("number");
    await expect(
      panel.getByText("Row 12: Has more values than the header; the extra values are dropped."),
    ).toBeVisible();
    const note = panel.getByText("Row 3: Left empty as number (amount).");
    await expect(note).toBeVisible();
    await panel.getByLabel("Type of amount").selectOption("string");
    await expect(note).toBeHidden();
    await panel.getByLabel("Type of amount").selectOption("number");
    await expect(note).toBeVisible();
    await panel.getByLabel("Type of amount").focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(panel.getByLabel("Type of amount"));

    await panel.getByLabel("Dataset name").fill(`Amounts ${Date.now()}`);
    await panel.getByRole("button", { name: "Import 12 rows" }).click();
    const lost = panel.getByRole("region", { name: "Some values would be lost" });
    // Each loss says how many rows it affects, with examples, so the types can be fixed.
    await expect(lost).toContainText("Column “amount” · 1 row affected · Examples: “n/a”");
    await expect(lost).toContainText("1 row affected · Examples: “extra”");
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "values that would be lost");

    // Back to preview, then importing again: nothing was acknowledged, so it asks again.
    await lost.getByRole("button", { name: "Back to preview" }).click();
    await expect(lost).toBeHidden();
    await panel.getByRole("button", { name: "Import 12 rows" }).click();
    await expect(lost).toContainText("“n/a”");

    // Fixing the column clears the acknowledgements; the next confirm lists only what is left.
    await lost.getByRole("button", { name: "Change “amount”" }).click();
    await expect(lost).toBeHidden();
    await expect(panel.getByLabel("Type of amount")).toBeFocused();
    await panel.getByLabel("Type of amount").selectOption("string");
    await panel.getByRole("button", { name: "Import 12 rows" }).click();
    await expect(lost).toContainText("“extra”");
    await expect(lost).not.toContainText("“n/a”");
    await lost.getByRole("button", { name: "Import anyway" }).click();
    await expect(panel.getByRole("heading", { name: "Imported with warnings" })).toBeVisible();
    await expect(panel).toContainText("12 rows and 3 columns");
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "partial result");
  } finally {
    await context.close();
  }
});

test("shows a rejected import, and Retry keeps the file type, sheet, and types", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({ storageState: await newEditor(browser) });
  const page = await context.newPage();
  try {
    await openDatasets(page);
    await page.getByRole("button", { name: "Import data" }).click();
    const panel = wizard(page);
    await panel.getByLabel("File type").selectOption("excel");
    await panel.getByLabel("File", { exact: true }).setInputFiles(fixtures("book.xlsx"));
    await expect(panel.getByLabel("Sheet")).toHaveAccessibleDescription(
      "Another sheet uploads the file again, which counts toward your 10 uploads per hour.",
    );
    await panel.getByLabel("Sheet").selectOption("Notes");
    await expect(panel.getByRole("cell", { name: "Budget" })).toBeVisible();
    const firstColumn = panel.locator('select[id="column-type-0"]');
    await expect(firstColumn).toHaveValue("string");
    await firstColumn.selectOption("boolean");

    await panel.getByRole("button", { name: "Choose another file" }).click();
    await panel.getByLabel("File", { exact: true }).setInputFiles(fixtures("macro.xlsm"));
    await expect(panel.getByRole("heading", { name: "Import rejected" })).toBeFocused();
    await expect(panel).toContainText("Nothing was imported from macro.xlsm.");
    await expect(panel.locator(".import-issue-error")).toHaveCount(1);
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "rejected result");

    await panel.getByRole("button", { name: "Retry" }).click();
    await expect(panel.getByLabel("File type")).toHaveValue("excel");
    await expect(panel).toContainText("Reads the sheet “Notes”, as before.");
    await panel.getByLabel("File", { exact: true }).setInputFiles(fixtures("book.xlsx"));
    await expect(panel.getByLabel("Sheet")).toHaveValue("Notes");
    await expect(panel.locator('select[id="column-type-0"]')).toHaveValue("boolean");
  } finally {
    await context.close();
  }
});

test("Replace data reaches a collaborator's open chart, after reviewing a newer revision", async ({
  browser,
  twoContexts,
}, testInfo) => {
  // A replaces through the wizard; B, another editor, has the chart open and makes the API
  // imports, so A's uploads stay well under the rate limit.
  const { a, b }: TwoContexts = twoContexts;
  const [stateA, stateB] = await Promise.all([newEditor(browser), newEditor(browser)]);
  await Promise.all([a.context.addCookies(stateA.cookies), b.context.addCookies(stateB.cookies)]);
  const name = `Regions ${Date.now()}`;
  const dataset = await importCsv(b.context.request, `${name}.csv`, "region,visits\nNorth,5\n");
  const created = await post(b.context.request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    datasetId: dataset.id,
  });
  expect(created.status()).toBe(201);
  const { chart } = (await created.json()) as { chart: { id: string } };

  await b.page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  const grid = b.page.getByRole("region", { name: `${name} rows` });
  await expect(grid.getByLabel("visits, North")).toHaveValue("5");

  // A opens Replace data at revision 1 and previews a file.
  await openDatasets(a.page);
  await a.page.getByRole("button", { name: `Replace data of ${name}` }).click();
  const panel = wizard(a.page);
  await panel.getByLabel("File", { exact: true }).setInputFiles({
    name: "update.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("region,visits\nNorth,42\nSouth,7\n"),
  });
  await expect(panel.getByRole("button", { name: "Replace data" })).toBeVisible();
  await expect(panel).toContainText(
    `Replaces every row of “${name}”, used by 1 chart. That chart shows the new data. You are replacing revision 1.`,
  );

  // Meanwhile the dataset moves on to revision 2, which B sees.
  await importCsv(b.context.request, "other.csv", "region,visits\nNorth,9\n", {
    id: dataset.id,
    revision: 1,
  });
  await expect(grid.getByLabel("visits, North")).toHaveValue("9");

  // A's confirm is stale: A reviews the latest rows, then replaces them.
  await panel.getByRole("button", { name: "Replace data" }).click();
  const changed = panel.getByRole("region", { name: "This dataset changed since you opened it" });
  await expect(changed.getByRole("cell", { name: "9" })).toBeVisible();
  await expect(changed).toContainText("It is now at revision 2, updated");
  await expect(changed.locator("time")).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T/);
  await expectNoAxeViolations(a.page);
  await attachScreenshot(a.page, testInfo, "stale replace");
  await changed.getByRole("button", { name: "Confirm replace again" }).click();
  await expect(panel.getByRole("heading", { name: "Import succeeded" })).toBeVisible();

  // B's open chart shows the new rows without reloading.
  await expect(grid.getByLabel("visits, North")).toHaveValue("42");
  await expect(grid.getByLabel("visits, South")).toHaveValue("7");
});

test("Try again resends a confirm whose answer was lost, and an expired upload offers Upload again", async ({
  browser,
}, testInfo) => {
  const editor = await newEditor(browser);
  const context = await browser.newContext({ storageState: editor });
  const page = await context.newPage();
  try {
    await openDatasets(page);
    await page.getByRole("button", { name: "Import data" }).click();
    const panel = wizard(page);
    await panel.getByLabel("File", { exact: true }).setInputFiles(fixtures("valid.csv"));
    const name = `Lost answer ${Date.now()}`;
    await panel.getByLabel("Dataset name").fill(name);

    // The first confirm reaches the server and imports, but its answer never arrives.
    const sent: string[] = [];
    await page.route("**/api/uploads/*/confirm", async (route) => {
      sent.push(route.request().postData() ?? "");
      if (sent.length === 1) {
        await route.fetch();
        await route.abort("failed");
      } else {
        await route.continue();
      }
    });
    await panel.getByRole("button", { name: /^Import [\d,]+ rows$/ }).click();
    const lost = panel.getByRole("alert");
    await expect(lost).toContainText("may have gone through");
    await expect(lost).not.toContainText("Nothing was imported");
    // Only the identical request is offered while the answer is unknown.
    await expect(panel.getByRole("button", { name: /^Import [\d,]+ rows$/ })).toBeHidden();
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "lost answer");
    await lost.getByRole("button", { name: "Try again" }).click();
    await expect(panel.getByRole("heading", { name: "Import succeeded" })).toBeVisible();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    const list = await context.request.get(`/api/workspaces/${workspaceId()}/datasets`);
    const { datasets } = (await list.json()) as { datasets: { name: string; revision: number }[] };
    expect(datasets.filter((dataset) => dataset.name === name)).toEqual([
      expect.objectContaining({ revision: 1 }),
    ]);
    await page.unroute("**/api/uploads/*/confirm");

    // An upload that expired before its confirm: Upload again, and no claim about the import.
    await panel.getByRole("button", { name: "Back to datasets" }).click();
    await page.getByRole("button", { name: "Import data" }).click();
    await panel.getByLabel("File", { exact: true }).setInputFiles(fixtures("valid.csv"));
    await page.route("**/api/uploads/*/confirm", (route) =>
      route.fulfill({
        status: 410,
        contentType: "application/json",
        body: JSON.stringify({ error: "upload_expired", message: "This upload has expired." }),
      }),
    );
    await panel.getByRole("button", { name: /^Import [\d,]+ rows$/ }).click();
    await expect(panel.getByRole("heading", { name: "This upload has expired" })).toBeFocused();
    await expect(panel).not.toContainText("Nothing was imported");
    await expect(panel.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Upload again" }).click();
    await expect(panel.getByLabel("File", { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});
