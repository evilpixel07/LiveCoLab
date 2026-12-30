import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE } from "./auth-state";
import { expect, test } from "./fixtures";

// Registration is limited to 5 per hour per IP, so this file registers one account.

test.describe("workspaces at 1440 px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("creates a workspace, sees the empty state, and creates a chart", async ({
    page,
    browser,
  }) => {
    const email = `workspace-${Date.now()}@example.test`;
    await page.goto("/register");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Display name").fill("Grace Hopper");
    await page.getByLabel("Password").fill("a long enough password");
    await page.getByRole("button", { name: "Create account" }).click();

    // No workspace yet: the create-workspace screen.
    await expect(page).toHaveURL(/\/w$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Create your workspace" }),
    ).toBeVisible();
    await expectNoAxeViolations(page);

    // A blank name is caught before any request.
    const name = page.getByLabel("Workspace name");
    const createRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/workspaces")) createRequests.push(request.method());
    });
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAccessibleDescription(
      "Shown to everyone in the workspace. Up to 80 characters. Enter a workspace name.",
    );
    await expect(name).toBeFocused();
    expect(createRequests).toEqual([]);

    // The page behind the form is live: the cursor has the visitor's name, and typing paints bars.
    await expect(page.locator('.live-cursor[data-owner="you"]')).toHaveText("Grace Hopper");
    await name.pressSequentially("Res");
    await expect(page.locator('.live-bar[data-owner="you"]').first()).toBeVisible();

    await name.fill("  Research team  ");
    await expect(name).not.toHaveAttribute("aria-invalid", "true");
    await page.getByRole("button", { name: "Create workspace" }).click();

    // The creator lands on the new workspace's overview.
    await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}$/);
    const overview = page.url();
    await expect(page.getByRole("heading", { level: 1, name: "Charts" })).toBeVisible();
    await expect(page.getByRole("banner")).toContainText("Research team");
    // Inside, the app keeps its own quiet look.
    await expect(page.locator(".live-wall")).toHaveCount(0);
    await expect(page.locator("body")).toHaveCSS("font-family", /^"Inter Variable"/);
    await expect(page.getByRole("heading", { level: 2, name: "No charts yet" })).toBeVisible();
    await expectNoAxeViolations(page);

    // Create chart adds a bar chart of the Sample data to the overview list.
    await page.getByRole("button", { name: "Create chart" }).click();
    await expect(page.getByText("Created “Monthly visits”.")).toBeVisible();
    const table = page.getByRole("table", { name: "Charts" });
    await expect(table.getByRole("columnheader")).toHaveText([
      "Title",
      "Type",
      "Dataset",
      "Updated",
    ]);
    const rows = table.getByRole("row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1).getByRole("cell")).toHaveText([
      "Monthly visits",
      "Bar",
      "Sample data",
      /\d/,
    ]);
    await expect(page.getByRole("heading", { level: 2, name: "No charts yet" })).toHaveCount(0);
    await expectNoAxeViolations(page);

    // The workspace and chart are stored: a reload shows them, and /w now opens the workspace.
    await page.reload();
    await expect(page.getByRole("banner")).toContainText("Research team");
    await page.goto("/w");
    await expect(page).toHaveURL(overview);
    await expect(page.getByRole("table", { name: "Charts" }).getByRole("row")).toHaveCount(2);

    // Another account is not a member, so the workspace is not found for it.
    const other = await browser.newContext({ storageState: SIGNED_IN_STATE });
    try {
      const otherPage = await other.newPage();
      const response = otherPage.waitForResponse((r) => r.url().includes("/api/workspaces/"));
      await otherPage.goto(overview);
      expect((await response).status()).toBe(404);
      await expect(
        otherPage.getByRole("heading", { level: 1, name: "Workspace not found" }),
      ).toBeVisible();
      await expect(otherPage.getByText("Research team")).toHaveCount(0);
      await expectNoAxeViolations(otherPage);
    } finally {
      await other.close();
    }
  });
});
