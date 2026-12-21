import { randomBytes } from "node:crypto";
import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// A chart for keyboard and screen reader users (V-EXP-06-1): tab into it, read every point with
// the arrow keys, also outside a zoomed view, with the tooltip open; the description names the
// filters; "View as table" lists what is plotted, filtered, a page of 100 rows at a time.

test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

const workspaceId = () => sharedWorkspacePath().split("/").at(-1) ?? "";

async function send(request: APIRequestContext, path: string, data: object) {
  const { token } = (await (await request.get("/api/auth/csrf")).json()) as { token: string };
  const response = await request.post(path, { headers: { "x-csrf-token": token }, data });
  expect(response.ok(), await response.text()).toBe(true);
  return response;
}

/** A new editor of the shared workspace, signed in; uploads are limited per user. */
async function newEditor(browser: Browser): Promise<BrowserContext> {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const invites = `/api/workspaces/${workspaceId()}/invites`;
    const { token } = (await (await send(admin.request, invites, { role: "editor" })).json()) as {
      token: string;
    };
    const editor = await browser.newContext();
    await send(editor.request, "/api/auth/register", {
      email: `a11y-${randomBytes(6).toString("hex")}@example.test`,
      displayName: "Keyboard editor",
      password: randomBytes(16).toString("base64url"),
    });
    await send(editor.request, `/api/invites/${token}/accept`, {});
    return editor;
  } finally {
    await admin.close();
  }
}

/** 150 days of temperatures, one row a day from 2026-01-01. */
function temperatures(): string {
  const day = (index: number) => new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10);
  const rows = Array.from({ length: 150 }, (_, index) => `${day(index)},${index % 20}`);
  return `date,temp\n${rows.join("\n")}\n`;
}

/** A bar chart of the temperatures, opened in `page`. */
async function barChart(editor: BrowserContext, page: Page) {
  const { token } = (await (await editor.request.get("/api/auth/csrf")).json()) as {
    token: string;
  };
  const upload = await editor.request.post(`/api/workspaces/${workspaceId()}/datasets/uploads`, {
    headers: { "x-csrf-token": token },
    multipart: {
      file: { name: "daily temps.csv", mimeType: "text/csv", buffer: Buffer.from(temperatures()) },
    },
  });
  expect(upload.status()).toBe(201);
  const { upload: preview } = (await upload.json()) as {
    upload: { id: string; columns: { type: string }[] };
  };
  const confirmed = await send(editor.request, `/api/uploads/${preview.id}/confirm`, {
    columns: preview.columns.map(({ type }) => ({ type })),
  });
  const { dataset } = (await confirmed.json()) as { dataset: { id: string } };
  const created = await send(editor.request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    datasetId: dataset.id,
  });
  const { chart } = (await created.json()) as { chart: { id: string } };
  await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  const inspector = page.getByRole("region", { name: "Data", exact: true });
  await inspector.getByLabel("X field").selectOption({ label: "date" });
  await inspector.getByRole("checkbox", { name: "temp", exact: true }).check();
  await expect(page.getByRole("img", { name: /^Bar chart of temp by date/ })).toBeVisible();
}

/** Presses Tab, or Shift+Tab, until `target` has the focus: how a keyboard user gets there. */
async function tabTo(page: Page, target: ReturnType<Page["getByRole"]>, key = "Tab") {
  for (let presses = 0; presses < 60; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  throw new Error("Tab never reached the element");
}

const day = (index: number) => new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10);

test("a keyboard user reads every value, also when zoomed, and the filtered table", async ({
  browser,
}, testInfo) => {
  test.slow();
  const editor = await newEditor(browser);
  try {
    const page = await editor.newPage();
    await barChart(editor, page);
    const plot = page.getByRole("application", { name: "Chart values" });
    const spoken = plot.locator("[aria-live]");
    const tooltip = page.locator(".chart-tooltip");

    // From the top of the page: Tab reaches the chart, which reads its first point.
    await page.getByRole("textbox", { name: "Chart title" }).focus();
    await tabTo(page, plot);
    await expect(spoken).toHaveText(`date: ${day(0)}. temp: 0`);
    await expect(tooltip).toContainText(`date: ${day(0)}`);
    await page.keyboard.press("ArrowRight");
    await expect(spoken).toHaveText(`date: ${day(1)}. temp: 1`);
    await expect(tooltip).toContainText(`date: ${day(1)}`);

    // Zoomed in from the keyboard, the arrow keys move the view instead of skipping points.
    const zoomIn = page.getByRole("button", { name: "Zoom in" });
    await tabTo(page, zoomIn, "Shift+Tab");
    for (let times = 0; times < 4; times += 1) await page.keyboard.press("Enter");
    const reset = page.getByRole("button", { name: "Reset zoom" });
    await expect(reset).toBeEnabled();
    // The zoom says what is in view; the keyboard starts at the first day there.
    const shown = page.locator(".chart-zoom-shown");
    const from = /^Showing (\S+) to (\S+)\.$/.exec((await shown.textContent()) ?? "")?.[1] ?? "";
    const first = Array.from({ length: 150 }, (_, index) => day(index)).indexOf(from);
    expect(first).toBeGreaterThan(0);
    await tabTo(page, plot);
    await expect(spoken).toHaveText(`date: ${day(first)}. temp: ${first % 20}`);
    // Back past the edge of the view, day by day: the view moves along, and says so.
    const moved = "The zoomed view moved to show it.";
    for (let at = first - 1; at >= 0; at -= 1) {
      await page.keyboard.press("ArrowLeft");
      await expect(spoken).toHaveText(`date: ${day(at)}. temp: ${at % 20}. ${moved}`);
    }
    await expect(shown).toHaveText(new RegExp(`^Showing ${day(0)} to `));
    // And on to day 30, every day read, none skipped.
    for (let at = 1; at <= 30; at += 1) {
      await page.keyboard.press("ArrowRight");
      await expect(spoken).toHaveText(new RegExp(`^date: ${day(at)}\\. temp: ${at % 20}(\\. |$)`));
    }
    await expect(spoken).toContainText(moved);
    await expect(tooltip).toContainText(`date: ${day(30)}`);
    await expect(shown).toHaveText(new RegExp(` to ${day(30)}\\.$`));
    await page.keyboard.press("Escape");
    await expect(spoken).toHaveText("");
    await tabTo(page, reset, "Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(reset).toBeDisabled();

    // The chart's description names the filters: here one of this viewer's own.
    const filters = page.getByRole("region", { name: "Filters" });
    await tabTo(page, filters.getByRole("slider", { name: "date to" }));
    await page.keyboard.press("ArrowLeft");
    await expect(
      page.getByRole("img", { name: /^Bar chart of temp by date\. Filtered in my view: .*date/ }),
    ).toBeVisible();
    await expectNoAxeViolations(page);

    // View as table: what is plotted, filtered, a page at a time; the zoom is not needed there.
    const toggle = page.getByRole("button", { name: "View as table" });
    await tabTo(page, toggle, "Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(plot).toHaveCount(0);
    await expect(page.getByRole("group", { name: "Zoom, only in your view" })).toHaveCount(0);
    const table = page.getByRole("table", { name: "temp by date" });
    await expect(table.getByRole("columnheader")).toHaveText(["date", "temp"]);
    await expect(table.getByRole("row")).toHaveCount(101);
    await expect(table.getByRole("row").nth(1)).toHaveText(`${day(0)}0`);
    await expect(page.getByText("Rows 1–100 of 149")).toBeVisible();
    await expectNoAxeViolations(page);
    const path = testInfo.outputPath("table.png");
    await page.screenshot({ path, fullPage: true });
    await testInfo.attach("table", { path, contentType: "image/png" });

    await tabTo(page, page.getByRole("button", { name: "Next rows" }));
    await page.keyboard.press("Enter");
    await expect(page.getByText("Rows 101–149 of 149")).toBeVisible();
    await expect(table.getByRole("row")).toHaveCount(50);
    // The last day was filtered out.
    await expect(table.getByRole("row").last()).toHaveText(`${day(148)}${148 % 20}`);
    await expect(page.getByRole("button", { name: "Next rows" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    // And back to the chart.
    await tabTo(page, toggle, "Shift+Tab");
    await page.keyboard.press("Space");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(plot).toBeVisible();
  } finally {
    await editor.close();
  }
});
