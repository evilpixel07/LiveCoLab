import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { APIRequestContext } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// An embedded chart on other sites (V-COL-06-2, V-SEC-04-1): A is the shared account (an admin),
// B a visitor of two host pages on their own origins, one allowed to show the embed and one not.

async function send(
  request: APIRequestContext,
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  data?: object,
) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const headers = { "x-csrf-token": token };
  const response = await request.fetch(path, { method, headers, ...(data && { data }) });
  expect(response.ok(), await response.text()).toBe(true);
  return response;
}

/** A site with one page that holds the snippet. Its origin differs from the app's in host. */
class HostSite {
  snippet = "";
  private server: Server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`<!doctype html><html lang="en"><title>Host</title><h1>Host</h1>${this.snippet}`);
  });
  async start(): Promise<void> {
    this.server.listen(0, "localhost");
    await once(this.server, "listening");
  }
  get origin(): string {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }
  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

const allowed = new HostSite();
const blocked = new HostSite();
test.beforeAll(() => Promise.all([allowed.start(), blocked.start()]));
test.afterAll(() => {
  allowed.stop();
  blocked.stop();
});

test("an embed works live on its sites only, until it is revoked", async ({
  browser,
  twoContexts: { b },
}, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const { request } = admin;
  const title = `Visits ${Date.now()}`;
  const made = await send(
    request,
    "POST",
    `/api${sharedWorkspacePath().replace("/w/", "/workspaces/")}/charts`,
    {
      type: "bar",
      title,
    },
  );
  const { chart } = (await made.json()) as { chart: { id: string } };
  const embedded = await send(request, "POST", `/api/charts/${chart.id}/share-links`, {
    type: "embed",
    audience: "public",
    allowedOrigins: [allowed.origin],
  });
  const { link, url, snippet } = (await embedded.json()) as {
    link: { id: string };
    url: string;
    snippet: string;
  };
  allowed.snippet = snippet;
  blocked.snippet = snippet;

  // The allowed site shows the chart, with its controls.
  await b.page.goto(allowed.origin);
  const frame = b.page.frameLocator("iframe");
  const heading = (name: string) => frame.getByRole("heading", { level: 1, name });
  await expect(heading(title)).toBeVisible();
  await expect(frame.getByRole("img", { name: /Visits/ }).first()).toBeVisible();
  await expect(frame.getByText("Made with LiveCoLab")).toBeVisible();
  await expect(frame.getByRole("link")).toHaveCount(0);
  await expectNoAxeViolations(b.page);
  await b.page.screenshot({ path: testInfo.outputPath("embed.png") });
  // The whole chart fits the snippet's height.
  const overflow = () =>
    frame.locator("html").evaluate((page) => page.scrollHeight - page.clientHeight);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await frame.getByRole("button", { name: "Zoom in" }).click();
  await expect(frame.getByRole("button", { name: "Reset zoom" })).toBeEnabled();
  await frame.getByRole("button", { name: "View as table" }).click();
  await expect(frame.getByRole("cell", { name: "120", exact: true })).toBeVisible();

  // A change by the team arrives without a reload.
  const editor = await admin.newPage();
  await editor.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  const january = editor.getByRole("textbox", { name: "Visits, January" });
  await january.fill("987");
  await january.press("Enter");
  await expect(frame.getByRole("cell", { name: "987", exact: true })).toBeVisible();
  await admin.close();

  // Another site is refused by the browser.
  const other = await b.context.newPage();
  const refusals: string[] = [];
  other.on("console", (message) => refusals.push(message.text()));
  await other.goto(blocked.origin);
  await expect.poll(() => refusals.join("\n")).toContain("frame-ancestors");
  await expect(other.frameLocator("iframe").getByText(title)).toHaveCount(0);

  // The address on its own opens the chart.
  await other.goto(url);
  await expect(other.getByRole("heading", { level: 1, name: title })).toBeVisible();

  // The list changes: the other site may show it from its next load, and the first may not.
  const again = await browser.newContext({ storageState: SIGNED_IN_STATE });
  await send(again.request, "PATCH", `/api/share-links/${link.id}`, {
    allowedOrigins: [blocked.origin],
  });
  await other.goto(blocked.origin);
  const second = other.frameLocator("iframe");
  await expect(second.getByRole("heading", { level: 1, name: title })).toBeVisible();
  await expect(heading(title)).toBeVisible();

  // Revoking ends both open frames, and a new load says so.
  await send(again.request, "DELETE", `/api/share-links/${link.id}`);
  const over = "This chart is no longer available";
  await Promise.all([
    expect(frame.getByRole("heading", { name: over })).toBeVisible({ timeout: 2000 }),
    expect(second.getByRole("heading", { name: over })).toBeVisible({ timeout: 2000 }),
  ]);
  await other.reload();
  await expect(second.getByRole("heading", { name: over })).toBeVisible();
  await other.setViewportSize({ width: 390, height: 844 });
  await other.screenshot({ path: testInfo.outputPath("embed-over.png") });
  await again.close();
});

test("an embed fits a phone", async ({ browser, page }, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const made = await send(
    admin.request,
    "POST",
    `/api${sharedWorkspacePath().replace("/w/", "/workspaces/")}/charts`,
    { type: "bar", title: "Phone embed" },
  );
  const { chart } = (await made.json()) as { chart: { id: string } };
  const embedded = await send(admin.request, "POST", `/api/charts/${chart.id}/share-links`, {
    type: "embed",
    audience: "public",
    allowedOrigins: ["*"],
    confirmAnyOrigin: true,
  });
  allowed.snippet = ((await embedded.json()) as { snippet: string }).snippet;
  await admin.close();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(allowed.origin);
  const frame = page.frameLocator("iframe");
  await expect(frame.getByRole("img", { name: /Visits/ }).first()).toBeVisible();
  const [wide, tall] = await frame
    .locator("html")
    .evaluate((root) => [
      root.scrollWidth - root.clientWidth,
      root.scrollHeight - root.clientHeight,
    ]);
  expect(wide).toBeLessThanOrEqual(0);
  expect(tall).toBeLessThanOrEqual(0);
  await page.screenshot({ path: testInfo.outputPath("embed-phone.png") });
});
