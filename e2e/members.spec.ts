import { randomBytes } from "node:crypto";
import type { APIRequestContext, Browser, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Members and chart access (AUTH-03 – AUTH-05, UX-01; V-AUTH-05-4 UI part): an admin changes a
// role and removes a member from Settings and the member's open chart reacts; editors see the
// member list without management controls; the restriction dialog states the D9 text and
// restricting closes the chart for members without access.

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

const CUTOFF_MS = 2000;

async function send(request: APIRequestContext, path: string, data: object, method = "POST") {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.fetch(path, { method, headers: { "x-csrf-token": token }, data });
}

function workspaceId(): string {
  return sharedWorkspacePath().split("/").at(-1) ?? "";
}

interface Member {
  name: string;
  context: BrowserContext;
}

/** A new user with a unique name, signed in to a new context, who joined with `role`. */
async function invite(browser: Browser, admin: BrowserContext, role: string): Promise<Member> {
  const created = await send(admin.request, `/api/workspaces/${workspaceId()}/invites`, { role });
  expect(created.status()).toBe(201);
  const { token } = (await created.json()) as { token: string };
  const context = await browser.newContext();
  const suffix = randomBytes(3).toString("hex");
  const name = `Pat ${role} ${suffix}`;
  const registered = await send(context.request, "/api/auth/register", {
    email: `members-${Date.now()}-${suffix}@example.test`,
    displayName: name,
    password: randomBytes(16).toString("base64url"),
  });
  expect(registered.status()).toBe(201);
  expect((await send(context.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
  return { name, context };
}

async function createChart(admin: BrowserContext) {
  const title = `Access ${Date.now()}`;
  const response = await send(admin.request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    title,
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return { title, path: `${sharedWorkspacePath()}/c/${chart.id}` };
}

async function openChart(page: Page, path: string, title: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(page.getByRole("banner").getByText(/^(Saved|View only)$/)).toBeVisible();
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

const ACCESS_DENIED = "This chart isn’t available";

test("an admin changes a role and removes a member in Settings, and the member's open chart reacts", async ({
  browser,
}, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const member = await invite(browser, admin, "editor");
  try {
    const { title, path } = await createChart(admin);
    const memberPage = await member.context.newPage();
    await openChart(memberPage, path, title);
    await expect(memberPage.getByRole("textbox", { name: "Chart title" })).toBeEnabled();

    const settings = await admin.newPage();
    await settings.goto(`${sharedWorkspacePath()}/settings`);
    const members = settings.getByRole("region", { name: "Members" });
    await expect(members.getByRole("cell", { name: member.name, exact: true })).toBeVisible();
    await members.getByLabel(`Role for ${member.name}`).selectOption("viewer");
    await expect(members.getByRole("status")).toHaveText(`${member.name} is now viewer.`);
    // The member's open chart switches to view-only within the cut-off limit.
    await expect(memberPage.getByRole("textbox", { name: "Chart title" })).toBeDisabled({
      timeout: CUTOFF_MS,
    });
    await expect(memberPage.getByText("View only").first()).toBeVisible();
    await expect(members.getByLabel(`Role for ${member.name}`)).toHaveValue("viewer");
    await expectNoAxeViolations(settings);
    await attachScreenshot(settings, testInfo, "members settings");

    // Removal asks first; Cancel keeps the member.
    await members.getByRole("button", { name: `Remove ${member.name}` }).click();
    const dialog = settings.getByRole("alertdialog", { name: `Remove ${member.name}?` });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expectNoAxeViolations(settings);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(members.getByRole("cell", { name: member.name, exact: true })).toBeVisible();
    await members.getByRole("button", { name: `Remove ${member.name}` }).click();
    await dialog.getByRole("button", { name: "Remove member" }).click();
    await expect(members.getByRole("status")).toHaveText(`${member.name} was removed.`);
    await expect(members.getByRole("cell", { name: member.name, exact: true })).toHaveCount(0);
    await expect(memberPage.getByRole("heading", { name: ACCESS_DENIED })).toBeVisible({
      timeout: CUTOFF_MS,
    });
  } finally {
    await Promise.all([admin.close(), member.context.close()]);
  }
});

test("the last admin cannot step down, and the reason is shown", async ({ browser }) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const settings = await admin.newPage();
    await settings.goto(`${sharedWorkspacePath()}/settings`);
    const members = settings.getByRole("region", { name: "Members" });
    const own = members.getByLabel("Role for you");
    await expect(own).toHaveValue("admin");
    await own.selectOption("editor");
    await expect(members.getByRole("alert")).toHaveText(
      "A workspace needs at least one admin. Make someone else an admin first.",
    );
    await expect(own).toHaveValue("admin");
  } finally {
    await admin.close();
  }
});

test("editors see members but no management controls, and no Share on a chart", async ({
  browser,
}) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const editor = await invite(browser, admin, "editor");
  try {
    const { title, path } = await createChart(admin);
    const page = await editor.context.newPage();
    await page.goto(`${sharedWorkspacePath()}/settings`);
    const members = page.getByRole("region", { name: "Members" });
    await expect(
      members.getByRole("cell", { name: `${editor.name} (you)`, exact: true }),
    ).toBeVisible();
    await expect(
      members.getByText("Only admins can change roles or remove members."),
    ).toBeVisible();
    await expect(members.getByRole("combobox")).toHaveCount(0);
    await expect(members.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Invite links" })).toHaveCount(0);
    await expectNoAxeViolations(page);

    await openChart(page, path, title);
    await expect(page.getByRole("button", { name: "Share" })).toHaveCount(0);
  } finally {
    await Promise.all([admin.close(), editor.context.close()]);
  }
});

test("restricting a chart states that its dataset stays visible, and closes it for members without access", async ({
  browser,
}, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const viewer = await invite(browser, admin, "viewer");
  const editor = await invite(browser, admin, "editor");
  try {
    const { title, path } = await createChart(admin);
    const viewerPage = await viewer.context.newPage();
    const editorPage = await editor.context.newPage();
    await openChart(viewerPage, path, title);
    await openChart(editorPage, path, title);

    const page = await admin.newPage();
    await openChart(page, path, title);
    await page.getByRole("banner").getByRole("button", { name: "Share" }).click();
    const access = page.getByRole("dialog", { name: "Chart access" });
    await expect(access).toBeVisible();
    // The editor keeps the chart through their own access.
    await access.getByLabel(`Access for ${editor.name}`).selectOption("edit");
    await expect(access.getByRole("status")).toHaveText("Access saved.");

    // The box stays clear until the restriction is confirmed.
    await access.getByRole("checkbox", { name: "Restrict this chart" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Restrict this chart?" });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(
      "Its dataset, Sample data, stays visible to every workspace member on the Datasets screen.",
    );
    await expect(confirm).toContainText(
      "Keep source rows that must stay private in a separate workspace.",
    );
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "restriction dialog");
    await confirm.getByRole("button", { name: "Restrict chart" }).click();
    await expect(access.getByRole("status")).toHaveText("Access saved.");
    await expect(access.getByRole("checkbox", { name: "Restrict this chart" })).toBeChecked();
    await expect(access.getByText("stays visible to every member")).toBeVisible();
    await expect(access.getByLabel(`Access for ${viewer.name}`)).toHaveValue("role");

    await expect(viewerPage.getByRole("heading", { name: ACCESS_DENIED })).toBeVisible({
      timeout: CUTOFF_MS,
    });
    await expect(editorPage.getByRole("textbox", { name: "Chart title" })).toBeEnabled();
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "chart access");

    await access.getByRole("button", { name: "Close" }).click();
    await expect(access).toBeHidden();
    await expect(page.getByRole("banner").getByRole("button", { name: "Share" })).toBeFocused();
  } finally {
    await Promise.all([admin.close(), viewer.context.close(), editor.context.close()]);
  }
});
