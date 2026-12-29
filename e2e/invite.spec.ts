import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// The shared account is the admin; the invited user registers through the link.
test.describe("invite links at 1440 px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("an admin invites an editor who registers through the link and joins", async ({
    browser,
    baseURL,
  }) => {
    const admin = await browser.newContext({
      storageState: SIGNED_IN_STATE,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const guest = await browser.newContext();
    try {
      const adminPage = await admin.newPage();
      const guestPage = await guest.newPage();
      const workspacePath = sharedWorkspacePath();

      // The admin creates an Editor invite in Settings and copies its link.
      await adminPage.goto(`${workspacePath}/settings`);
      await expect(
        adminPage.getByRole("heading", { level: 2, name: "Invite links" }),
      ).toBeVisible();
      await adminPage.getByLabel("Role", { exact: true }).selectOption("editor");
      await adminPage.getByRole("button", { name: "Create invite link" }).click();
      const linkField = adminPage.getByRole("textbox", { name: "Invite link" });
      await expect(linkField).toHaveValue(/\/invite\/[A-Za-z0-9_-]{43}$/);
      const link = await linkField.inputValue();
      // The server builds the link from APP_ORIGIN, which the e2e server sets to this origin.
      expect(link.startsWith(`${baseURL}/invite/`)).toBe(true);
      await adminPage.getByRole("button", { name: "Copy link" }).click();
      await expect(adminPage.getByText("Link copied.")).toBeVisible();
      expect(await adminPage.evaluate(() => navigator.clipboard.readText())).toBe(link);
      const rows = adminPage.getByRole("table", { name: "Invite links" }).getByRole("row");
      await expect(rows.nth(1)).toContainText("Editor");
      await expect(rows.nth(1)).toContainText("Active");
      await expectNoAxeViolations(adminPage);

      // A signed-out visitor is sent to sign in, switches to registering, and comes back.
      await guestPage.goto(link);
      await expect(guestPage).toHaveURL(/\/signin\?next=%2Finvite%2F/);
      await expect(
        guestPage.getByText("Sign in or create an account to accept your invite."),
      ).toBeVisible();
      await guestPage.getByRole("link", { name: "Create an account" }).click();
      await expect(guestPage).toHaveURL(/\/register\?next=%2Finvite%2F/);
      // The address changes just before the form does, and both forms have an email field.
      await expect(
        guestPage.getByRole("heading", { level: 1, name: "Create your account" }),
      ).toBeVisible();
      await guestPage.getByLabel("Email").fill(`invitee-${Date.now()}@example.test`);
      await guestPage.getByLabel("Display name").fill("Invited Editor");
      await guestPage.getByLabel("Password").fill("a long enough password");
      await guestPage.getByRole("button", { name: "Create account" }).click();

      await expect(guestPage).toHaveURL(new URL(link).pathname);
      await expect(
        guestPage.getByRole("heading", { level: 1, name: "Join Shared workspace" }),
      ).toBeVisible();
      await expect(
        guestPage.getByText("You’re invited to join this workspace as Editor."),
      ).toBeVisible();
      await expectNoAxeViolations(guestPage);

      // Joining lands on the workspace overview with the editor role.
      await guestPage.getByRole("button", { name: "Join workspace" }).click();
      await expect(guestPage).toHaveURL(workspacePath);
      await expect(guestPage.getByRole("banner")).toContainText("Shared workspace");
      await expect(guestPage.getByRole("button", { name: "Create chart" })).toBeVisible();
      const workspace = await guestPage.request.get(`/api/workspaces/${workspacePath.slice(3)}`);
      expect(((await workspace.json()) as { workspace: { role: string } }).workspace.role).toBe(
        "editor",
      );

      // The link worked once: opening it again says so, and the admin sees it as used.
      await guestPage.goto(link);
      await expect(
        guestPage.getByRole("heading", { level: 1, name: "This invite is no longer valid" }),
      ).toBeVisible();
      await adminPage.reload();
      await expect(rows.nth(1)).toContainText("Used");

      // A revoked link is no longer valid either.
      await adminPage.getByLabel("Role", { exact: true }).selectOption("viewer");
      await adminPage.getByRole("button", { name: "Create invite link" }).click();
      await expect(linkField).not.toHaveValue(link);
      const revokedLink = await linkField.inputValue();
      await expect(rows.nth(1)).toContainText("Viewer");
      await rows
        .nth(1)
        .getByRole("button", { name: /^Revoke/ })
        .click();
      await expect(rows.nth(1)).toContainText("Revoked");
      await guestPage.goto(revokedLink);
      await expect(
        guestPage.getByRole("heading", { level: 1, name: "This invite is no longer valid" }),
      ).toBeVisible();
      await expectNoAxeViolations(guestPage);
    } finally {
      await Promise.all([admin.close(), guest.close()]);
    }
  });
});

test("ignores a sign-in return path that is off-site or not an invite page", async ({
  browser,
}) => {
  const context = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const page = await context.newPage();
    for (const next of ["https://evil.example/invite/abc", "//evil.example/invite/abc", "/w/x"]) {
      await page.goto(`/signin?next=${encodeURIComponent(next)}`);
      await expect(page).toHaveURL(sharedWorkspacePath());
    }
  } finally {
    await context.close();
  }
});
