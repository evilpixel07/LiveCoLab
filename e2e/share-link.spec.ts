import { randomBytes } from "node:crypto";
import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// A chart opened through a share link (V-COL-05-2, V-COL-05-3): A is the shared account (an
// admin), B a workspace viewer who opens links, or a visitor without an account.

test.use({ viewport: { width: 1440, height: 900 } });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

let stateA: StorageState;
const viewer = { email: "", password: "" };

/** POSTs JSON with a CSRF token, as the app does. */
async function post(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.post(path, { headers: { "x-csrf-token": token }, data });
}

function workspaceId(): string {
  return sharedWorkspacePath().split("/").at(-1) ?? "";
}

test.beforeAll(async ({ browser }) => {
  const contextA = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const contextB = await browser.newContext();
  try {
    const invite = await post(contextA.request, `/api/workspaces/${workspaceId()}/invites`, {
      role: "viewer",
    });
    expect(invite.status()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    viewer.email = `linker-${Date.now()}@example.test`;
    viewer.password = randomBytes(16).toString("base64url");
    const registered = await post(contextB.request, "/api/auth/register", {
      email: viewer.email,
      displayName: "Viewer Vi",
      password: viewer.password,
    });
    expect(registered.status()).toBe(201);
    const accepted = await post(contextB.request, `/api/invites/${token}/accept`, {});
    expect(accepted.ok()).toBe(true);
    stateA = await contextA.storageState();
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
  }
});

/** A bar chart of the Sample data's Visits by Month, created by A; its title and path. */
async function createChart(request: APIRequestContext) {
  const title = `Visits ${Date.now()}`;
  const response = await post(request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    title,
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return { title, chartPath: `${sharedWorkspacePath()}/c/${chart.id}` };
}

async function shareLink(request: APIRequestContext, chartId: string, audience: string) {
  const made = await post(request, `/api/charts/${chartId}/share-links`, {
    type: "link",
    audience,
  });
  expect(made.status()).toBe(201);
  const { link, url } = (await made.json()) as { link: { id: string }; url: string };
  return { id: link.id, path: new URL(url).pathname };
}

const revoke = async (request: APIRequestContext, linkId: string) => {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const done = await request.delete(`/api/share-links/${linkId}`, {
    headers: { "x-csrf-token": token },
  });
  expect(done.status()).toBe(204);
};

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

test("a public link shows a live, view-only chart to anyone, until it is revoked", async ({
  twoContexts,
}, testInfo) => {
  const { a, b } = twoContexts;
  await a.context.addCookies(stateA.cookies);
  const { title, chartPath } = await createChart(a.context.request);
  const link = await shareLink(a.context.request, chartPath.split("/").at(-1) ?? "", "public");

  // Everything the visitor's page receives, over HTTP and the socket.
  const received: string[] = [];
  b.page.on("response", (response) => {
    if (response.url().includes("/api/public/")) {
      void response.text().then((text) => received.push(text));
    }
  });
  b.page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => received.push(payload.toString()));
  });
  const opened = await b.page.goto(link.path);
  expect(opened?.headers()["x-robots-tag"]).toBe("noindex");
  await expect(heading(b.page, title)).toBeVisible();
  await expect(b.page.getByText("View only")).toBeVisible();
  await expect(b.page.getByRole("img", { name: /Visits/ }).first()).toBeVisible();
  await expect(b.page.getByRole("link", { name: "Open in LiveCoLab" })).toHaveCount(0);
  await expectNoAxeViolations(b.page);
  await b.page.screenshot({ path: testInfo.outputPath("shared-page.png") });

  // Exploring: zoom, and the values as a table.
  await b.page.getByRole("button", { name: "Zoom in" }).click();
  await expect(b.page.getByRole("button", { name: "Reset zoom" })).toBeEnabled();
  await b.page.getByRole("button", { name: "Reset zoom" }).click();
  await b.page.getByRole("button", { name: "View as table" }).click();
  await expect(b.page.getByRole("cell", { name: "120", exact: true })).toBeVisible();

  // A edits; the visitor sees it without reloading.
  await a.page.goto(chartPath);
  const january = a.page.getByRole("textbox", { name: "Visits, January" });
  await january.fill("987");
  await january.press("Enter");
  await expect(b.page.getByRole("cell", { name: "987", exact: true })).toBeVisible();
  const field = a.page.getByRole("textbox", { name: "Chart title" });
  await field.fill(`${title} live`);
  await field.press("Enter");
  await expect(heading(b.page, `${title} live`)).toBeVisible();

  for (const text of ["Shared tester", "Sample data", "authorId", "email", workspaceId()]) {
    expect(received.join("\n"), text).not.toContain(text);
    expect(await b.page.content(), text).not.toContain(text);
  }
  for (const name of ["Chat", "Comments", "History", "Share"]) {
    await expect(b.page.getByRole("button", { name })).toHaveCount(0);
  }

  await b.page.setViewportSize({ width: 390, height: 844 });
  await b.page.getByRole("button", { name: "View as table" }).click();
  await b.page.screenshot({ path: testInfo.outputPath("shared-phone.png") });
  await revoke(a.context.request, link.id);
  const gone = b.page.getByRole("heading", { name: "This link is no longer available" });
  await expect(gone).toBeVisible({ timeout: 2000 });
  await expectNoAxeViolations(b.page);
  await b.page.reload();
  await expect(gone).toBeVisible();
});

test("a members link asks for sign-in, and denies a member who cannot view the chart", async ({
  twoContexts,
}) => {
  const { a, b } = twoContexts;
  await a.context.addCookies(stateA.cookies);
  const { title, chartPath } = await createChart(a.context.request);
  const chartId = chartPath.split("/").at(-1) ?? "";
  const link = await shareLink(a.context.request, chartId, "members");
  await b.page.goto(link.path);
  await expect(b.page.getByRole("heading", { name: "Sign in to see this chart" })).toBeVisible();
  await b.page.getByRole("link", { name: "Sign in" }).click();
  await expect(heading(b.page, "Sign in")).toBeVisible();
  // Signing in leads back to the chart.
  await b.page.getByLabel("Email").fill(viewer.email);
  await b.page.getByLabel("Password").fill(viewer.password);
  await b.page.getByRole("button", { name: "Sign in" }).click();
  await expect(heading(b.page, title)).toBeVisible();
  expect(new URL(b.page.url()).pathname).toBe(link.path);
  await expect(b.page.getByRole("link", { name: "Open in LiveCoLab" })).toHaveAttribute(
    "href",
    chartPath,
  );

  const csrf = await a.context.request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const restricted = await a.context.request.put(`/api/charts/${chartId}/access`, {
    headers: { "x-csrf-token": token },
    data: { restricted: true, overrides: [] },
  });
  expect(restricted.ok()).toBe(true);
  const denied = b.page.getByRole("heading", { name: "This chart isn’t available" });
  await expect(denied).toBeVisible();
  await b.page.reload();
  await expect(denied).toBeVisible();
});
