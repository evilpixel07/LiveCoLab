import { randomBytes } from "node:crypto";
import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// The Share dialog (AUTH-05, COL-05, COL-06, UX-01; V-AUTH-05-2 UI part, V-UX-01-1): an admin
// creates, copies, and revokes links and embeds with the access they give in view; editors and
// viewers cannot manage them.

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

const API_WORKSPACE = () => `/api${sharedWorkspacePath().replace("/w/", "/workspaces/")}`;

async function send(request: APIRequestContext, path: string, data?: object, method = "POST") {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.fetch(path, { method, headers: { "x-csrf-token": token }, ...(data && { data }) });
}

async function createChart(admin: BrowserContext, name: string) {
  const title = `${name} ${Date.now()}`;
  const response = await send(admin.request, `${API_WORKSPACE()}/charts`, { type: "bar", title });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return { id: chart.id, title };
}

async function openShare(page: Page, chart: { id: string; title: string }) {
  await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  await expect(page.getByRole("heading", { level: 1, name: chart.title })).toBeVisible();
  await page.getByRole("banner").getByRole("button", { name: "Share", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Share chart" });
  await expect(dialog.getByRole("tab", { name: "People" })).toBeVisible();
  return dialog;
}

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

async function adminPage(browser: Browser) {
  const context = await browser.newContext({
    storageState: SIGNED_IN_STATE,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  return { context, page: await context.newPage() };
}

test("an admin creates, copies, and revokes a public link, and sees who can open it", async ({
  browser,
  twoContexts: { b },
}, testInfo) => {
  const { context, page } = await adminPage(browser);
  const chart = await createChart(context, "Shared");
  const dialog = await openShare(page, chart);
  const status = dialog.getByRole("status");
  await expect(
    dialog.getByText(
      "Every workspace member can see this chart. It has no public links or embeds.",
    ),
  ).toBeVisible();

  // The tabs work from the keyboard.
  await dialog.getByRole("tab", { name: "People" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("tab", { name: "Links" })).toBeFocused();
  await expect(dialog.getByText("No active links.")).toBeVisible();

  // Members only unless the admin chooses otherwise.
  const audience = dialog.getByLabel("Who can open it");
  await expect(audience).toHaveValue("members");
  await audience.selectOption("public");
  await dialog.getByRole("textbox", { name: "Name (optional)" }).fill("Board pack");
  await dialog.getByRole("combobox", { name: "Expires" }).selectOption("7");
  await dialog.getByRole("button", { name: "Create link" }).click();
  await expect(status).toHaveText("Link created. Copy it now.");
  await expect(dialog.getByText(/^Anyone with the link can view\. Expires /)).toBeVisible();
  await expect(dialog.getByText("1 public link shows it to people outside.")).toBeVisible();
  await expect(audience).toHaveValue("members");
  await expectNoAxeViolations(page);
  await page.screenshot({ path: testInfo.outputPath("links.png") });

  await dialog.getByRole("button", { name: "Copy link" }).click();
  await expect(status).toHaveText("Link copied.");
  const url = await clipboard(page);
  await b.page.goto(url);
  await expect(b.page.getByRole("heading", { level: 1, name: chart.title })).toBeVisible();

  // The address is not shown again after the dialog closes; focus returns to Share.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const share = page.getByRole("banner").getByRole("button", { name: "Share", exact: true });
  await expect(share).toBeFocused();
  await share.click();
  await dialog.getByRole("tab", { name: "Links" }).click();
  await expect(dialog.getByText("Board pack")).toBeVisible();
  await expect(dialog.getByLabel("New link")).toHaveCount(0);

  // Revoking asks first, cuts the open viewer off, and folds the link away.
  await dialog.getByRole("button", { name: "Revoke Board pack" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Revoke this link?" });
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expectNoAxeViolations(page);
  await confirm.getByRole("button", { name: "Revoke link" }).click();
  await expect(b.page.getByText("This link is no longer available")).toBeVisible({ timeout: 2000 });
  await expect(status).toHaveText("Link revoked.");
  await expect(dialog.getByRole("heading", { name: "Active links" })).toBeFocused();
  await expect(dialog.getByText("No active links.")).toBeVisible();
  await expect(dialog.getByText("Board pack")).toBeHidden();
  await dialog.getByText("Revoked and expired (1)").click();
  await expect(dialog.getByText("Board pack")).toBeVisible();
  await expect(dialog.getByText("It has no public links or embeds.")).toBeVisible();
  await context.close();
});

test("an admin creates an embed for listed sites, changes them, and confirms any website", async ({
  browser,
}, testInfo) => {
  const { context, page } = await adminPage(browser);
  const chart = await createChart(context, "Embedded");
  const dialog = await openShare(page, chart);
  const status = dialog.getByRole("status");
  await dialog.getByRole("tab", { name: "Embeds" }).click();

  const sites = dialog.getByLabel("Allowed sites");
  await sites.fill("example.com");
  await dialog.getByRole("button", { name: "Create embed" }).click();
  await expect(dialog.getByText("“example.com” isn’t a site address.")).toBeVisible();
  await expect(sites).toBeFocused();
  await expect(sites).toHaveAttribute("aria-invalid", "true");
  await expectNoAxeViolations(page);

  await sites.fill("https://blog.example\nhttps://news.example");
  await dialog.getByRole("textbox", { name: "Name (optional)" }).fill("Blog");
  await dialog.getByRole("button", { name: "Create embed" }).click();
  await expect(status).toHaveText("Embed created. Copy its code now.");
  await expect(
    dialog.getByText(/view\. Sites: https:\/\/blog\.example, https:\/\/news\.example\. Never/),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Copy code" }).click();
  await expect(status).toHaveText("Code copied.");
  const src = /^<iframe src="([^"]+)"/.exec(await clipboard(page))?.[1] ?? "";
  const policy = async () =>
    (await page.request.get(src)).headers()["content-security-policy"] ?? "";
  expect(await policy()).toContain("frame-ancestors https://blog.example https://news.example");
  await page.screenshot({ path: testInfo.outputPath("embeds.png") });

  await dialog.getByRole("button", { name: "Change sites of Blog" }).click();
  const form = dialog.getByRole("form", { name: "Sites of Blog" });
  await expect(form.getByLabel("Allowed sites")).toBeFocused();
  await form.getByLabel("Allowed sites").fill("https://shop.example");
  await form.getByRole("button", { name: "Save sites" }).click();
  await expect(status).toHaveText("Sites saved. They apply the next time a page loads.");
  expect(await policy()).toMatch(/frame-ancestors https:\/\/shop\.example(;|$)/);

  // Any website asks again; cancelling creates nothing.
  await dialog.getByRole("checkbox", { name: "Any website" }).check();
  await dialog.getByRole("button", { name: "Create embed" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Allow any website?" });
  await expectNoAxeViolations(page);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Create embed" }).click();
  await confirm.getByRole("button", { name: "Allow any website" }).click();
  await expect(status).toHaveText("Embed created. Copy its code now.");
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  await expect(dialog.getByText("2 embeds show it to people outside.")).toBeVisible();

  // Restricting the chart leaves them working, and says so (D61).
  await dialog.getByRole("tab", { name: "People" }).click();
  await dialog.getByRole("checkbox", { name: "Restrict this chart" }).click();
  const restrict = page.getByRole("alertdialog", { name: "Restrict this chart?" });
  await expect(restrict).toContainText("2 embeds still work. Revoke them");
  await restrict.getByRole("button", { name: "Restrict chart" }).click();
  await expect(status).toHaveText("Access saved.");
  await expect(
    dialog.getByRole("paragraph").filter({ hasText: "2 embeds still work." }),
  ).toBeVisible();
  await expect(
    dialog.getByText(/^Only admins can see this chart in the workspace\./),
  ).toBeVisible();
  await expectNoAxeViolations(page);

  // It fits a phone, without scrolling sideways.
  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ["People", "Links", "Embeds"]) {
    await dialog.getByRole("tab", { name: tab }).click();
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  }
  await expectNoAxeViolations(page);
  await page.screenshot({ path: testInfo.outputPath("embeds-phone.png") });
  await context.close();
});

test("a failed load or change says so and can be tried again", async ({ browser }) => {
  const { context, page } = await adminPage(browser);
  const chart = await createChart(context, "Failing");
  await page.route("**/share-links", (route) => route.abort());
  await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  await page.getByRole("banner").getByRole("button", { name: "Share", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Share chart" });
  await expect(dialog.getByRole("heading", { name: "Could not load sharing" })).toBeVisible();
  await page.unroute("**/share-links");
  await dialog.getByRole("button", { name: /try again|retry/i }).click();
  await dialog.getByRole("tab", { name: "Links" }).click();

  // What was typed stays after a failure.
  await page.route("**/share-links", (route) => route.abort());
  await dialog.getByRole("textbox", { name: "Name (optional)" }).fill("Kept");
  await dialog.getByRole("button", { name: "Create link" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Could not reach the server.");
  await expect(dialog.getByRole("textbox", { name: "Name (optional)" })).toHaveValue("Kept");
  await page.unroute("**/share-links");
  await dialog.getByRole("button", { name: "Create link" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Link created. Copy it now.");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await context.close();
});

test("access set in the dialog goes above and below a role, and lets nobody else manage links", async ({
  browser,
}) => {
  const { context: admin, page: adminTab } = await adminPage(browser);
  const chart = await createChart(admin, "Guarded");
  const linksPath = `/api/charts/${chart.id}/share-links`;
  const made = await send(admin.request, linksPath, { type: "link", audience: "members" });
  const { link } = (await made.json()) as { link: { id: string } };

  const people: { name: string; level: "view" | "edit"; context: BrowserContext }[] = [];
  for (const [role, level] of [
    ["editor", "view"],
    ["viewer", "edit"],
  ] as const) {
    const invited = await send(admin.request, `${API_WORKSPACE()}/invites`, { role });
    const { token } = (await invited.json()) as { token: string };
    const context = await browser.newContext();
    const suffix = randomBytes(4).toString("hex");
    const name = `Sam ${role} ${suffix}`;
    const registered = await send(context.request, "/api/auth/register", {
      email: `sharing-${suffix}@example.test`,
      displayName: name,
      password: randomBytes(16).toString("base64url"),
    });
    expect(registered.status()).toBe(201);
    expect((await send(context.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
    people.push({ name, level, context });
  }

  const dialog = await openShare(adminTab, chart);
  for (const { name, level } of people) {
    const select = dialog.getByLabel(`Access for ${name}`);
    const saved = adminTab.waitForResponse((response) => response.request().method() === "PUT");
    await select.selectOption(level);
    expect((await saved).status()).toBe(200);
    await expect(dialog.getByRole("status")).toHaveText("Access saved.");
    await expect(select).toHaveValue(level);
  }

  for (const { level, context } of people) {
    const page = await context.newPage();
    await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
    const title = page.getByRole("textbox", { name: "Chart title" });
    if (level === "edit") await expect(title).toBeEnabled();
    else {
      await expect(page.getByRole("banner").getByText("View only")).toBeVisible();
      await expect(title).toBeDisabled();
    }
    await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);

    const refused = [
      await context.request.get(linksPath),
      await send(context.request, linksPath, { type: "link", audience: "public" }),
      await send(
        context.request,
        `/api/share-links/${link.id}`,
        { allowedOrigins: ["https://a.example"] },
        "PATCH",
      ),
      await send(context.request, `/api/share-links/${link.id}`, undefined, "DELETE"),
    ];
    expect(refused.map((response) => response.status())).toEqual([403, 403, 403, 403]);
    await context.close();
  }
  const kept = (await (await admin.request.get(linksPath)).json()) as {
    links: { status: string }[];
  };
  expect(kept.links.map(({ status }) => status)).toEqual(["active"]);
  await admin.close();
});
