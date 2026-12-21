import { randomBytes, randomUUID } from "node:crypto";
import type { APIRequestContext, Browser, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Comparing with a second dataset (V-EXP-04-1): overlaid or side by side on one scale, seen live
// by everyone, saved against the version its editor reviewed, and hidden with a notice from
// someone who cannot read that dataset.

test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
const workspaceId = () => sharedWorkspacePath().split("/").at(-1) ?? "";

async function send(
  request: APIRequestContext,
  method: "POST" | "PUT" | "DELETE",
  path: string,
  data: object,
) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const headers = { "x-csrf-token": token };
  const response = await request.fetch(path, { method, headers, data });
  expect(response.ok(), await response.text()).toBe(true);
  return response;
}

async function newMember(
  browser: Browser,
  admin: BrowserContext,
  role: "viewer" | "editor",
): Promise<StorageState> {
  return (await newMemberWithId(browser, admin, role)).state;
}

/** A new member of the shared workspace: their signed-in state and user ID. */
async function newMemberWithId(
  browser: Browser,
  admin: BrowserContext,
  role: "viewer" | "editor",
): Promise<{ state: StorageState; id: string }> {
  const path = `/api/workspaces/${workspaceId()}/invites`;
  const { token } = (await (await send(admin.request, "POST", path, { role })).json()) as {
    token: string;
  };
  const member = await browser.newContext();
  try {
    const registered = await send(member.request, "POST", "/api/auth/register", {
      email: `compare-${randomBytes(6).toString("hex")}@example.test`,
      displayName: `Compare ${role}`,
      password: randomBytes(16).toString("base64url"),
    });
    const { user } = (await registered.json()) as { user: { id: string } };
    await send(member.request, "POST", `/api/invites/${token}/accept`, {});
    return { state: await member.storageState(), id: user.id };
  } finally {
    await member.close();
  }
}

/** Imports the CSV as a new dataset called `name`. */
async function importCsv(request: APIRequestContext, name: string, csv: string) {
  const { token } = (await (await request.get("/api/auth/csrf")).json()) as { token: string };
  const upload = await request.post(`/api/workspaces/${workspaceId()}/datasets/uploads`, {
    headers: { "x-csrf-token": token },
    multipart: {
      file: { name: `${name}.csv`, mimeType: "text/csv", buffer: Buffer.from(csv) },
    },
  });
  expect(upload.status()).toBe(201);
  const { upload: preview } = (await upload.json()) as {
    upload: { id: string; columns: { type: string }[] };
  };
  const confirmed = await send(request, "POST", `/api/uploads/${preview.id}/confirm`, {
    columns: preview.columns.map(({ type }) => ({ type })),
  });
  const { dataset } = (await confirmed.json()) as {
    dataset: { id: string; columns: { id: string; name: string }[] };
  };
  return dataset;
}

const ACTUALS = "date,visits\n2026-01-01,10\n2026-01-02,20\n2026-01-04,40\n";
const BUDGET = "date,plan\n2026-01-02,200\n2026-01-03,300\n2026-01-04,400\n";

/** A chart on the actuals, opened in each page, and a budget to compare it with. */
async function scene(admin: BrowserContext, type: string, pages: Page[]) {
  const actuals = await importCsv(admin.request, "actuals", ACTUALS);
  const budget = await importCsv(admin.request, "budget", BUDGET);
  const created = await send(admin.request, "POST", `/api/workspaces/${workspaceId()}/charts`, {
    type,
    datasetId: actuals.id,
  });
  const { chart } = (await created.json()) as { chart: { id: string } };
  for (const page of pages) await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  const [first] = pages;
  if (first === undefined) throw new Error("no page");
  const inspector = first.getByRole("region", { name: "Data", exact: true });
  await inspector.getByLabel("X field").selectOption({ label: "date" });
  await inspector.getByRole("checkbox", { name: "visits", exact: true }).check();
  for (const page of pages)
    await expect(page.getByRole("img", { name: / of visits/ })).toBeVisible();
  return { actuals, budget, chartId: chart.id };
}

const form = (page: Page) => page.getByRole("region", { name: "Compare with another dataset" });
const summary = (page: Page) => page.getByRole("region", { name: "Comparison", exact: true });
const save = (page: Page) => form(page).getByRole("button", { name: "Save for everyone" });
const ACCESS_DENIED = "This chart isn’t available";

async function openForm(page: Page, datasetId: string) {
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await form(page).getByLabel("Dataset").selectOption(datasetId);
  await expect(form(page).getByRole("checkbox", { name: "plan" })).toBeChecked();
}

/** What the arrow keys read in one chart: the chart itself is only pixels. */
async function readChart(page: Page, name = "Chart values"): Promise<string[]> {
  const plot = page.getByRole("application", { name, exact: true });
  const spoken = plot.locator("[aria-live]");
  await plot.press("Escape");
  const read: string[] = [];
  for (;;) {
    await plot.press("ArrowRight");
    const text = (await spoken.textContent()) ?? "";
    if (text === read.at(-1)) return read;
    read.push(text);
  }
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("an overlay and side by side charts reach a collaborator live", async ({
  browser,
}, testInfo) => {
  test.slow();
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const viewer = await browser.newContext({
    storageState: await newMember(browser, admin, "viewer"),
  });
  try {
    const [a, b] = [await admin.newPage(), await viewer.newPage()];
    const errors: string[] = [];
    for (const page of [a, b]) {
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
    }
    const { budget } = await scene(admin, "line", [a, b]);
    await expect(b.getByRole("button", { name: "Compare", exact: true })).toHaveCount(0);

    // The fields with the same names are chosen already; nothing is shared before it is saved.
    await openForm(a, budget.id);
    await expect(form(a).getByLabel("Match field in actuals")).toHaveValue(/.+/);
    await expectNoAxeViolations(a);
    await expect(summary(b)).toHaveCount(0);
    await save(a).click();
    await expect(form(a)).toHaveCount(0);
    for (const page of [a, b]) {
      await expect(
        page.getByRole("img", {
          name: "Line chart of visits, plan by date, comparing actuals with budget",
        }),
      ).toBeVisible();
      await expect(summary(page)).toContainText("matching date with date. Overlay.");
      await expect(summary(page)).toContainText(
        "2 values match; 1 value only in actuals and 1 value only in budget, shown with a gap.",
      );
    }
    expect(await readChart(b)).toEqual([
      "date: 2026-01-01. visits · actuals: 10",
      "date: 2026-01-02. visits · actuals: 20",
      "date: 2026-01-04. visits · actuals: 40",
    ]);
    // Down goes to the budget's line, at the same date.
    const plot = b.getByRole("application", { name: "Chart values" });
    await plot.press("ArrowDown");
    await expect(plot.locator("[aria-live]")).toHaveText("date: 2026-01-04. plan · budget: 400");
    await plot.press("ArrowLeft");
    await expect(plot.locator("[aria-live]")).toHaveText("date: 2026-01-03. plan · budget: 300");
    await attachScreenshot(b, testInfo, "overlay");
    await expectNoAxeViolations(b);

    // Side by side: two named charts with the same dates.
    await a.getByRole("button", { name: "Edit comparison" }).click();
    await form(a).getByLabel("Layout").selectOption({ label: "Side by side" });
    await save(a).click();
    for (const page of [a, b]) {
      await expect(
        page.getByRole("img", { name: /^Line chart of visits.*actuals$/ }),
      ).toBeVisible();
      await expect(page.getByRole("img", { name: /^Line chart of plan.*budget$/ })).toBeVisible();
    }
    expect((await readChart(b, "Chart values of actuals")).join()).not.toContain("300");
    expect((await readChart(b, "Chart values of budget")).join()).toContain("300");
    await attachScreenshot(b, testInfo, "side-by-side");
    await expectNoAxeViolations(b);
    await b.setViewportSize({ width: 390, height: 844 });
    await attachScreenshot(b, testInfo, "side-by-side-phone");
    await b.setViewportSize({ width: 1440, height: 1000 });

    // The comparison dataset changes elsewhere: both pages follow.
    const plan = budget.columns.find(({ name }) => name === "plan")?.id;
    const condition = { columnId: plan, op: "gte", value: 400 };
    await send(admin.request, "PUT", `/api/datasets/${budget.id}/pipeline`, {
      steps: [{ id: randomUUID(), type: "filter", condition }],
      basePipelineVersion: 0,
    });
    for (const page of [a, b]) {
      await expect(summary(page)).toContainText("1 value matches; 2 values only in actuals");
    }

    // A filter on the match field narrows both; one on another field only the chart's own data.
    const filters = b.getByRole("region", { name: "Filters" });
    await filters.getByRole("slider", { name: "date to" }).press("ArrowLeft");
    await expect(summary(b)).toContainText("budget has no rows to show.");
    await expect(summary(b)).not.toContainText("Filters on other fields");
    await filters.getByRole("button", { name: "Clear my filters" }).click();
    await filters.getByLabel("Range of").selectOption({ label: "visits" });
    await filters.getByRole("slider", { name: "visits from" }).press("ArrowRight");
    await expect(summary(b)).toContainText("Filters on other fields narrow only actuals.");
    await expect(summary(b)).toContainText("1 value matches; 1 value only in actuals");
    await expect(summary(a)).not.toContainText("Filters on other fields");

    await a.getByRole("button", { name: "Edit comparison" }).click();
    await form(a).getByRole("button", { name: "Stop comparing" }).click();
    for (const page of [a, b]) await expect(summary(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await admin.close();
    await viewer.close();
  }
});

test("a comparison saved over another editor's change is refused and can be reviewed", async ({
  browser,
}, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const other = await browser.newContext({
    storageState: await newMember(browser, admin, "editor"),
  });
  try {
    const [a, b] = [await admin.newPage(), await other.newPage()];
    const { budget } = await scene(admin, "bar", [a, b]);
    await openForm(a, budget.id);
    await openForm(b, budget.id);
    await form(a).getByLabel("Layout").selectOption({ label: "Side by side" });
    await save(b).click();
    // Seeing the other editor's comparison arrive is not reviewing it.
    await expect(summary(a)).toContainText("Overlay.");
    await save(a).click();
    await expect(form(a).getByRole("alert")).toContainText("yours was not saved");
    await expect(summary(a)).toContainText("Overlay.");
    await expect(form(a).getByLabel("Layout")).toHaveValue("side-by-side");
    await expect(summary(b)).toContainText("Overlay.");
    await attachScreenshot(a, testInfo, "conflict");
    await expectNoAxeViolations(a);

    await save(a).click();
    for (const page of [a, b]) await expect(summary(page)).toContainText("Side by side.");
  } finally {
    await admin.close();
    await other.close();
  }
});

test("a comparison dataset that cannot be read is hidden with a notice", async ({ browser }) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const page = await admin.newPage();
    const { budget, chartId } = await scene(admin, "bar", [page]);
    await openForm(page, budget.id);
    await save(page).click();
    await expect(page.getByRole("img", { name: /comparing actuals with budget/ })).toBeVisible();

    // What the server answers once access is lost; its own tests cover when it does.
    await page.route(`**/api/charts/${chartId}/comparison`, (route) =>
      route.fulfill({ json: { comparison: { status: "unavailable" } } }),
    );
    await page.reload();
    await expect(summary(page)).toContainText("the comparison is hidden");
    await expect(summary(page)).not.toContainText("budget");
    await expect(page.getByRole("img", { name: "Bar chart of visits by date" })).toBeVisible();
  } finally {
    await admin.close();
  }
});

test("compared heatmaps of different measures get their own labeled color scales", async ({
  browser,
}, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  // An editor of their own, as uploads are limited per user.
  const editor = await browser.newContext({
    storageState: await newMember(browser, admin, "editor"),
  });
  try {
    const page = await editor.newPage();
    const own = "date,region,visits\n2026-01-01,North,10\n2026-01-02,South,20\n";
    const other = "date,area,plan\n2026-01-01,North,200\n2026-01-02,South,300\n";
    const actuals = await importCsv(editor.request, "regional actuals", own);
    const budget = await importCsv(editor.request, "regional budget", other);
    const created = await send(editor.request, "POST", `/api/workspaces/${workspaceId()}/charts`, {
      type: "heatmap",
      datasetId: actuals.id,
    });
    const { chart } = (await created.json()) as { chart: { id: string } };
    await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
    const inspector = page.getByRole("region", { name: "Data", exact: true });
    await inspector.getByLabel("X field").selectOption({ label: "date" });
    await inspector.getByLabel("Y field").selectOption({ label: "region" });
    await inspector.getByLabel("Value field").selectOption({ label: "visits (number)" });
    await expect(page.getByRole("img", { name: /^Heatmap of visits/ })).toBeVisible();

    // No field of the comparison is called region: the editor is asked to choose one.
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await form(page).getByLabel("Dataset").selectOption(budget.id);
    const yField = form(page).getByLabel("Comparison y field");
    await expect(yField).toHaveAttribute("aria-invalid", "true");
    await expect(yField).toHaveAccessibleDescription(
      "Choose the comparison y field: no field matches region by name and type.",
    );
    await expectNoAxeViolations(page);
    await yField.selectOption({ label: "area" });
    await expect(yField).not.toHaveAttribute("aria-invalid");
    await save(page).click();

    for (const [measure, name] of [
      ["visits", "regional actuals"],
      ["plan", "regional budget"],
    ]) {
      await expect(
        page.getByRole("img", { name: new RegExp(`its own color scale for ${measure}, ${name}$`) }),
      ).toBeVisible();
    }
    await expect(summary(page)).toContainText(
      "The heatmaps show different measures, visits in regional actuals and plan in regional budget, so each has its own color scale",
    );
    await attachScreenshot(page, testInfo, "heatmap-scales");
    await expectNoAxeViolations(page);
  } finally {
    await admin.close();
    await editor.close();
  }
});

test("a viewer who loses access while the chart is open keeps no comparison", async ({
  browser,
}) => {
  test.slow();
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  // The editor uploads, as uploads are limited per user; the admin changes access.
  const editor = await browser.newContext({
    storageState: await newMember(browser, admin, "editor"),
  });
  const member = await newMemberWithId(browser, admin, "viewer");
  const viewer = await browser.newContext({ storageState: member.state });
  try {
    const [a, b] = [await editor.newPage(), await viewer.newPage()];
    const { budget, chartId } = await scene(editor, "line", [a, b]);
    await openForm(a, budget.id);
    await save(a).click();
    const compared = (page: Page) =>
      page.getByRole("img", { name: /comparing actuals with budget/ });
    await expect(compared(b)).toBeVisible();

    // While the chart stays open, comparison:updated makes a fresh read, which the server
    // answers as it would for a dataset the viewer cannot read now.
    const comparisonPath = `**/api/charts/${chartId}/comparison`;
    let reads = 0;
    await b.route(comparisonPath, (route) => {
      reads += 1;
      return route.fulfill({ json: { comparison: { status: "unavailable" } } });
    });
    const plan = budget.columns.find(({ name }) => name === "plan")?.id;
    const steps = (value: number) => [
      { id: randomUUID(), type: "filter", condition: { columnId: plan, op: "gte", value } },
    ];
    await send(editor.request, "PUT", `/api/datasets/${budget.id}/pipeline`, {
      steps: steps(0),
      basePipelineVersion: 0,
    });
    await expect(summary(b)).toContainText("the comparison is hidden");
    expect(reads).toBeGreaterThan(0);
    await expect(compared(b)).toHaveCount(0);
    await expect(summary(b)).not.toContainText("budget");
    await expect(b.getByRole("img", { name: "Line chart of visits by date" })).toBeVisible();
    await expect(compared(a)).toBeVisible();

    // Readable again: the next change loads it again.
    await b.unroute(comparisonPath);
    await send(editor.request, "PUT", `/api/datasets/${budget.id}/pipeline`, {
      steps: steps(1),
      basePipelineVersion: 1,
    });
    await expect(compared(b)).toBeVisible();

    // The chart is restricted: it closes, and the server refuses the comparison, though the
    // viewer can still read the dataset itself (D9).
    const access = `/api/charts/${chartId}/access`;
    await send(admin.request, "PUT", access, { restricted: true, overrides: [] });
    await expect(b.getByRole("heading", { name: ACCESS_DENIED })).toBeVisible();
    await expect(compared(b)).toHaveCount(0);
    await expect(summary(b)).toHaveCount(0);
    const refused = await viewer.request.get(`/api/charts/${chartId}/comparison`);
    expect([403, 404]).toContain(refused.status());
    expect(await refused.text()).not.toContain(budget.id);
    expect((await viewer.request.get(`/api/datasets/${budget.id}`)).status()).toBe(200);

    // Open to the viewer again, then removed from the workspace while the chart is open.
    await send(admin.request, "PUT", access, { restricted: false, overrides: [] });
    await b.reload();
    await expect(compared(b)).toBeVisible();
    await send(
      admin.request,
      "DELETE",
      `/api/workspaces/${workspaceId()}/members/${member.id}`,
      {},
    );
    await expect(b.getByRole("heading", { name: ACCESS_DENIED })).toBeVisible();
    await expect(compared(b)).toHaveCount(0);
    await expect(summary(b)).toHaveCount(0);
    const removed = await viewer.request.get(`/api/charts/${chartId}/comparison`);
    expect(removed.status()).toBe(404);
    expect(await removed.text()).not.toContain(budget.id);
  } finally {
    await admin.close();
    await editor.close();
    await viewer.close();
  }
});
