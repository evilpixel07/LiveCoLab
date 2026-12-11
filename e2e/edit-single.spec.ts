import { randomBytes } from "node:crypto";
import type { APIRequestContext, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// The shared account is the workspace admin, so it can create and edit charts.
test.use({ storageState: SIGNED_IN_STATE, viewport: { width: 1440, height: 900 } });

/** POSTs JSON with a CSRF token, as the app does. */
async function post(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.post(path, { headers: { "x-csrf-token": token }, data });
}

/** Creates a bar chart with a unique title in the shared workspace; returns its title and ID. */
async function createChart(page: Page) {
  const title = `Visits ${Date.now()}`;
  const workspaceId = sharedWorkspacePath().split("/").at(-1) ?? "";
  const response = await post(page.request, `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    title,
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return { title, chartPath: `${sharedWorkspacePath()}/c/${chart.id}` };
}

/** Records CSP violations from the first script on each page, and console errors. */
async function watchForErrors(page: Page) {
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  return async () => {
    expect(
      await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
    ).toEqual([]);
    expect(consoleErrors).toEqual([]);
  };
}

test("a title edit and a cell edit are saved and survive a reload", async ({ page }) => {
  const expectNoErrors = await watchForErrors(page);
  const { title, chartPath } = await createChart(page);

  // The overview links each chart to its editor.
  await page.goto(sharedWorkspacePath());
  await page.getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(chartPath);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  const header = page.getByRole("banner");
  await expect(header.getByRole("status")).toHaveText("Saved");

  // The ECharts bar chart drew on its canvas, and the table holds the Sample data.
  await expect(page.getByRole("img", { name: "Bar chart of Visits by Month" })).toBeVisible();
  await expect(page.locator(".chart-canvas canvas")).toHaveCount(1);
  const march = page.getByRole("textbox", { name: "Visits, March" });
  await expect(march).toHaveValue("170");
  await expect(page.getByRole("textbox", { name: "Month, April" })).toHaveValue("April");
  await expectNoAxeViolations(page);

  // Edit the title: the header follows at once, and the status returns to Saved after the ack.
  const titleField = page.getByRole("textbox", { name: "Chart title" });
  await titleField.fill("Weekly visits");
  await titleField.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "Weekly visits" })).toBeVisible();
  await expect(header.getByRole("status")).toHaveText("Saved");

  // Edit a cell.
  await march.fill("200");
  await march.press("Enter");
  await expect(march).toHaveValue("200");
  await expect(header.getByRole("status")).toHaveText("Saved");

  // A blank title is refused inline and nothing is sent.
  await titleField.fill("   ");
  await titleField.press("Enter");
  await expect(titleField).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("Enter a chart title.")).toBeVisible();
  await titleField.press("Escape");
  await expect(titleField).toHaveValue("Weekly visits");

  // No CSP violation from ECharts or the editor so far.
  await expectNoErrors();

  // Both edits are stored on the server: a reload shows them, with nothing left pending.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: "Weekly visits" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Chart title" })).toHaveValue("Weekly visits");
  await expect(page.getByRole("textbox", { name: "Visits, March" })).toHaveValue("200");
  await expect(header.getByRole("status")).toHaveText("Saved");
  expect(
    await page.evaluate(() =>
      Object.keys(sessionStorage).filter((key) => key.startsWith("livecolab:pending:")),
    ),
  ).toEqual([]);
  await expectNoErrors();
});

test("a viewer sees the chart with disabled controls and a view-only label", async ({
  page,
  browser,
}) => {
  const { title, chartPath } = await createChart(page);
  const workspaceId = sharedWorkspacePath().split("/").at(-1) ?? "";
  const invite = await post(page.request, `/api/workspaces/${workspaceId}/invites`, {
    role: "viewer",
  });
  expect(invite.status()).toBe(201);
  const { token } = (await invite.json()) as { token: string };

  const viewer = await browser.newContext();
  try {
    const viewerPage = await viewer.newPage();
    const registered = await post(viewerPage.request, "/api/auth/register", {
      email: `viewer-${Date.now()}@example.test`,
      displayName: "Chart viewer",
      password: randomBytes(16).toString("base64url"),
    });
    expect(registered.status()).toBe(201);
    const accepted = await post(viewerPage.request, `/api/invites/${token}/accept`, {});
    expect(accepted.ok()).toBe(true);

    const expectNoErrors = await watchForErrors(viewerPage);
    await viewerPage.goto(chartPath);
    await expect(viewerPage.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(viewerPage.getByRole("banner")).toContainText("View only");
    await expect(viewerPage.getByRole("textbox", { name: "Chart title" })).toBeDisabled();
    await expect(viewerPage.getByRole("textbox", { name: "Visits, March" })).toBeDisabled();
    await expect(viewerPage.getByRole("textbox", { name: "Visits, March" })).toHaveValue("170");
    await expect(
      viewerPage.getByRole("img", { name: "Bar chart of Visits by Month" }),
    ).toBeVisible();
    await expectNoAxeViolations(viewerPage);
    await expectNoErrors();
  } finally {
    await viewer.close();
  }
});
