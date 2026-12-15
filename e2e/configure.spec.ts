import { randomBytes, randomUUID } from "node:crypto";
import type { APIRequestContext, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test, type TwoContexts } from "./fixtures";

// The Configure inspector and the toolbar's chart type (V-RTV-02-1, V-RTV-02-2): every change
// in A is one setField operation that appears in B without navigation. A is the shared
// account (admin), B an editor, and a third account a viewer, each joined through an invite.

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

let stateA: StorageState;
let editorState: StorageState;
let viewerState: StorageState;

async function post(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.post(path, { headers: { "x-csrf-token": token }, data });
}

function workspaceId(): string {
  return sharedWorkspacePath().split("/").at(-1) ?? "";
}

/** Registers a new account in `context` and joins the shared workspace with `role`. */
async function joinAs(admin: APIRequestContext, context: BrowserContext, role: string) {
  const invite = await post(admin, `/api/workspaces/${workspaceId()}/invites`, { role });
  expect(invite.status()).toBe(201);
  const { token } = (await invite.json()) as { token: string };
  const registered = await post(context.request, "/api/auth/register", {
    email: `${role}-${Date.now()}-${randomBytes(3).toString("hex")}@example.test`,
    displayName: `Configure ${role}`,
    password: randomBytes(16).toString("base64url"),
  });
  expect(registered.status()).toBe(201);
  expect((await post(context.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
  return context.storageState();
}

test.beforeAll(async ({ browser }) => {
  const contexts = await Promise.all([
    browser.newContext({ storageState: SIGNED_IN_STATE }),
    browser.newContext(),
    browser.newContext(),
  ]);
  const [admin, editor, viewer] = contexts;
  try {
    if (admin === undefined || editor === undefined || viewer === undefined) throw new Error();
    editorState = await joinAs(admin.request, editor, "editor");
    viewerState = await joinAs(admin.request, viewer, "viewer");
    stateA = await admin.storageState();
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

async function createBarChart(request: APIRequestContext) {
  const response = await post(request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    title: `Configure ${Date.now()}`,
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return `${sharedWorkspacePath()}/c/${chart.id}`;
}

function inspector(page: Page) {
  return page.getByRole("complementary", { name: "Inspector" });
}

/** Waits until A's edits are confirmed by the server. */
async function saved(page: Page) {
  await expect(page.getByRole("banner").getByRole("status")).toHaveText("Saved");
}

/** Types into a commit-on-Enter field. */
async function commit(page: Page, label: string, text: string) {
  const field = inspector(page).getByLabel(label, { exact: true });
  await field.fill(text);
  await field.press("Enter");
}

test("changes made in A's toolbar and inspector appear in B without navigation", async ({
  twoContexts,
}, testInfo) => {
  const { a, b }: TwoContexts = twoContexts;
  await Promise.all([
    a.context.addCookies(stateA.cookies),
    b.context.addCookies(editorState.cookies),
  ]);
  const chartPath = await createBarChart(a.context.request);
  await Promise.all([a.page.goto(chartPath), b.page.goto(chartPath)]);
  await Promise.all([saved(a.page), saved(b.page)]);
  await expect(b.page.getByRole("img", { name: "Bar chart of Visits by Month" })).toBeVisible();

  // Configure groups the bar chart's settings under Data, Axes, and Appearance.
  for (const group of ["Data", "Axes", "Appearance"]) {
    await expect(inspector(a.page).getByRole("heading", { name: group })).toBeVisible();
  }
  await expect(inspector(a.page).getByLabel("Stack bars")).toBeVisible();
  await expect(inspector(a.page).getByLabel("Color scale")).toHaveCount(0);
  await expectNoAxeViolations(a.page);

  // Title (on the canvas).
  const title = a.page.getByLabel("Chart title");
  await title.fill("Team visits");
  await title.press("Enter");
  await expect(b.page.getByRole("heading", { level: 1 })).toHaveText("Team visits");

  // Axis labels, which also name the drawing.
  await commit(a.page, "X axis label", "Months");
  await commit(a.page, "Y axis label", "Visitors");
  await saved(a.page);
  await expect(inspector(b.page).getByLabel("X axis label")).toHaveValue("Months");
  await expect(b.page.getByRole("img", { name: "Bar chart of Visitors by Months" })).toBeVisible();

  // Color scheme.
  await inspector(a.page).getByLabel("Color scheme").selectOption("teal");
  await expect(inspector(b.page).getByLabel("Color scheme")).toHaveValue("teal");

  // An encoding: the aggregation.
  await inspector(a.page).getByLabel("Aggregation").selectOption("sum");
  await expect(inspector(b.page).getByLabel("Aggregation")).toHaveValue("sum");

  // Type, from the toolbar: bar to scatter keeps Visits as y but asks for a numeric x, since
  // Month is text. Both browsers show the empty state until it is set.
  await a.page.getByLabel("Chart type").selectOption("scatter");
  await expect(b.page.getByLabel("Chart type")).toHaveValue("scatter");
  for (const page of [a.page, b.page]) {
    await expect(page.getByRole("heading", { name: "Nothing to draw yet" })).toBeVisible();
    await expect(
      inspector(page).getByText("Choose a numeric x field to draw this chart."),
    ).toBeVisible();
    await expect(inspector(page).getByLabel("Visits", { exact: true })).toBeChecked();
    // Scatter plots have no aggregation or bar stacking.
    await expect(inspector(page).getByLabel("Aggregation")).toHaveCount(0);
    await expect(inspector(page).getByLabel("Stack bars")).toHaveCount(0);
  }
  await expect(inspector(a.page).getByLabel("X field")).toHaveAttribute("aria-invalid", "true");
  await attachScreenshot(a.page, testInfo, "scatter asking for a numeric x");

  // Choosing a numeric x draws the scatter plot in both, and the prompt goes away.
  const xField = inspector(a.page).getByLabel("X field");
  await xField.selectOption({ label: "Visits (number)" });
  await saved(a.page);
  for (const page of [a.page, b.page]) {
    await expect(
      page.getByRole("img", { name: "Scatter plot of Visitors by Months" }),
    ).toBeVisible();
    await expect(inspector(page).getByText("Choose a numeric x field")).toHaveCount(0);
  }
  await expect(inspector(b.page).getByLabel("X field")).toHaveValue(await xField.inputValue());

  // The settings are stored: B still sees them after a reload.
  await b.page.reload();
  await expect(b.page.getByLabel("Chart type")).toHaveValue("scatter");
  await expect(inspector(b.page).getByLabel("Color scheme")).toHaveValue("teal");
  await expect(inspector(b.page).getByLabel("Y axis label")).toHaveValue("Visitors");
  await attachScreenshot(b.page, testInfo, "scatter configured in B after reload");
});

test("a viewer sees the settings disabled with a view-only label", async ({ browser }) => {
  const admin = await browser.newContext({ storageState: stateA });
  const viewer = await browser.newContext({ storageState: viewerState });
  try {
    const chartPath = await createBarChart(admin.request);
    const page = await viewer.newPage();
    await page.goto(chartPath);
    await expect(page.getByRole("img", { name: "Bar chart of Visits by Month" })).toBeVisible();
    await expect(page.getByLabel("Chart type")).toBeDisabled();
    await expect(inspector(page).getByText("View only")).toBeVisible();
    for (const label of ["X field", "Aggregation", "X axis label", "Color scheme", "Stack bars"]) {
      await expect(inspector(page).getByLabel(label), label).toBeDisabled();
    }
    await expectNoAxeViolations(page);
  } finally {
    await Promise.all([admin.close(), viewer.close()]);
  }
});

test("a viewer of a dataset with steps gets its output, refreshed after an editor's cell edit", async ({
  browser,
}) => {
  const admin = await browser.newContext({ storageState: stateA });
  const viewer = await browser.newContext({ storageState: viewerState });
  try {
    const chartPath = await createBarChart(admin.request);
    const chartId = chartPath.split("/").at(-1) ?? "";
    const snapshot = (await (await admin.request.get(`/api/charts/${chartId}`)).json()) as {
      chart: { dataset: { id: string } };
      columns: { id: string; name: string }[];
    };
    const visits = snapshot.columns.find((column) => column.name === "Visits")?.id ?? "";
    // Months with more than 150 visits: March (170) and April (155).
    const csrf = (await (await admin.request.get("/api/auth/csrf")).json()) as { token: string };
    const saved = await admin.request.put(`/api/datasets/${snapshot.chart.dataset.id}/pipeline`, {
      headers: { "x-csrf-token": csrf.token },
      data: {
        steps: [
          {
            type: "filter",
            id: randomUUID(),
            condition: { columnId: visits, op: "gt", value: 150 },
          },
        ],
        basePipelineVersion: 0,
      },
    });
    expect(saved.status()).toBe(200);

    const page = await viewer.newPage();
    await page.goto(chartPath);
    await expect(page.getByRole("img", { name: "Bar chart of Visits by Month" })).toBeVisible();
    await expect(page.getByText("These are the rows after the dataset’s steps")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Visits, March" })).toBeDisabled();
    await expect(page.getByRole("textbox", { name: "Visits, April" })).toHaveValue("155");
    await expect(page.getByRole("textbox", { name: "Visits, January" })).toHaveCount(0);

    // The editor has the raw rows, every month, and raises January past the filter.
    const editor = await admin.newPage();
    await editor.goto(chartPath);
    const january = editor.getByRole("textbox", { name: "Visits, January" });
    await expect(january).toBeEditable();
    await january.fill("200");
    await january.press("Enter");
    await expect(page.getByRole("textbox", { name: "Visits, January" })).toHaveValue("200");
    await expectNoAxeViolations(page);
  } finally {
    await Promise.all([admin.close(), viewer.close()]);
  }
});

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}
