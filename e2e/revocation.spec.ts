import { randomBytes } from "node:crypto";
import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Live revocation with a chart already open (V-AUTH-02-3, V-AUTH-06-2 – V-AUTH-06-4, V-AUTH-05-1
// socket part, V-SEC-05-1 sessions part): sign-out ends that session's other tabs within 2 s
// while the same user's other browser keeps editing; a downgrade keeps live updates but
// switches to view-only; removal and a removed override close the chart. Each test uses new
// members, so the shared admin's session is never signed out.

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

/** AC-AUTH-02-3 and AC-AUTH-06-2 (PROPOSAL). */
const CUTOFF_MS = 2000;
const PASSWORD = randomBytes(16).toString("base64url");

async function post(request: APIRequestContext, path: string, data: object, method = "POST") {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.fetch(path, { method, headers: { "x-csrf-token": token }, data });
}

function workspaceId(): string {
  return sharedWorkspacePath().split("/").at(-1) ?? "";
}

/** The shared admin, for API calls and an open editor page. */
async function adminContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ storageState: SIGNED_IN_STATE });
}

interface Member {
  id: string;
  email: string;
  context: BrowserContext;
}

/** A new user, signed in to a new context, who joined the shared workspace with `role`. */
async function invite(browser: Browser, admin: BrowserContext, role: string): Promise<Member> {
  const created = await post(admin.request, `/api/workspaces/${workspaceId()}/invites`, { role });
  expect(created.status()).toBe(201);
  const { token } = (await created.json()) as { token: string };
  const context = await browser.newContext();
  const email = `revoked-${Date.now()}-${randomBytes(3).toString("hex")}@example.test`;
  const registered = await post(context.request, "/api/auth/register", {
    email,
    displayName: `Member ${role}`,
    password: PASSWORD,
  });
  expect(registered.status()).toBe(201);
  const { user } = (await registered.json()) as { user: { id: string } };
  expect((await post(context.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
  return { id: user.id, email, context };
}

/** A bar chart created by the admin; returns its ID, title, and editor path. */
async function createChart(admin: BrowserContext) {
  const title = `Revocation ${Date.now()}`;
  const response = await post(admin.request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    title,
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return { chartId: chart.id, title, path: `${sharedWorkspacePath()}/c/${chart.id}` };
}

function memberPath(member: Member) {
  return `/api/workspaces/${workspaceId()}/members/${member.id}`;
}

/** Records the Socket.IO events the page receives, by name. */
function watchEvents(page: Page): { name: string; payload: unknown }[] {
  const received: { name: string; payload: unknown }[] = [];
  page.on("websocket", (ws) => {
    ws.on("framereceived", ({ payload }) => {
      const match = /^42(\[[\s\S]*\])$/.exec(payload.toString());
      if (match === null) return;
      const [name, body] = JSON.parse(match[1] ?? "[]") as [string, unknown];
      received.push({ name, payload: body });
    });
  });
  return received;
}

/** Opens the chart and waits until it is joined: "Saved" for editors, "View only" for viewers. */
async function openChart(page: Page, path: string, title: string, viewer = false) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  if (viewer) await expect(page.getByText("View only").first()).toBeVisible();
  else await expect(page.getByRole("banner").getByRole("status")).toHaveText("Saved");
}

async function retitle(page: Page, title: string) {
  const field = page.getByRole("textbox", { name: "Chart title" });
  await field.fill(title);
  await field.press("Enter");
}

const ACCESS_DENIED = "This chart isn’t available";

test("sign-out ends the session in its other tabs within 2 s; the user's other browser keeps editing", async ({
  browser,
}) => {
  const admin = await adminContext(browser);
  const member = await invite(browser, admin, "editor");
  const otherBrowser = await browser.newContext();
  try {
    const login = await post(otherBrowser.request, "/api/auth/login", {
      email: member.email,
      password: PASSWORD,
    });
    expect(login.status()).toBe(200);
    const { title, path } = await createChart(admin);
    const signOutTab = await member.context.newPage();
    const otherTab = await member.context.newPage();
    const elsewhere = await otherBrowser.newPage();
    const otherTabEvents = watchEvents(otherTab);
    for (const page of [signOutTab, otherTab, elsewhere]) await openChart(page, path, title);
    const session = (await member.context.cookies()).find((cookie) => cookie.httpOnly);
    expect(session).toBeDefined();

    await signOutTab.getByRole("button", { name: "Account menu" }).click();
    await signOutTab.getByRole("button", { name: "Sign out" }).click();
    await expect(signOutTab).toHaveURL(/\/signin$/);
    // The other tab of the same browser is told and shows sign-in, within the cut-off limit.
    await expect(otherTab.getByText("Your session ended. Sign in again to continue.")).toBeVisible({
      timeout: CUTOFF_MS,
    });
    await expect(otherTab.getByRole("button", { name: "Sign in" })).toBeVisible();
    expect(otherTabEvents.map((event) => event.name)).toContain("session:revoked");
    // The session is revoked on the server, not just forgotten by the browser.
    const reused = await otherBrowser.request.get("/api/auth/me", {
      headers: { cookie: `${session?.name}=${session?.value}` },
    });
    expect(reused.status()).toBe(401);

    // The same user's other browser has its own session and keeps editing.
    await retitle(elsewhere, `${title} still editing`);
    await expect(elsewhere.getByRole("banner").getByRole("status")).toHaveText("Saved");
    await expect(
      elsewhere.getByRole("heading", { level: 1, name: `${title} still editing` }),
    ).toBeVisible();
  } finally {
    await Promise.all([admin.close(), member.context.close(), otherBrowser.close()]);
  }
});

test("a downgrade to view keeps live updates, switches to view-only, and discards a waiting edit", async ({
  browser,
}) => {
  const admin = await adminContext(browser);
  const member = await invite(browser, admin, "editor");
  try {
    const { title, path } = await createChart(admin);
    const adminPage = await admin.newPage();
    const page = await member.context.newPage();
    const events = watchEvents(page);
    await openChart(adminPage, path, title);
    await openChart(page, path, title);
    const titleField = page.getByRole("textbox", { name: "Chart title" });
    await expect(titleField).toBeEnabled();

    // Online: the change reaches the open chart within the limit.
    const lowered = await post(admin.request, memberPath(member), { role: "viewer" }, "PATCH");
    expect(lowered.status()).toBe(200);
    await expect(page.getByText("View only").first()).toBeVisible({ timeout: CUTOFF_MS });
    await expect(titleField).toBeDisabled();
    expect(events).toContainEqual({
      name: "access:changed",
      payload: expect.objectContaining({ level: "view" }),
    });
    // Live updates continue.
    await retitle(adminPage, `${title} by the admin`);
    await expect(
      page.getByRole("heading", { level: 1, name: `${title} by the admin` }),
    ).toBeVisible();

    // With an edit waiting offline, the downgrade lands on reconnect and the edit is dropped.
    expect((await post(admin.request, memberPath(member), { role: "editor" }, "PATCH")).ok()).toBe(
      true,
    );
    await expect(titleField).toBeEnabled({ timeout: CUTOFF_MS });
    await member.context.setOffline(true);
    await retitle(page, `${title} offline`);
    await expect(page.getByRole("heading", { level: 1, name: `${title} offline` })).toBeVisible();
    expect((await post(admin.request, memberPath(member), { role: "viewer" }, "PATCH")).ok()).toBe(
      true,
    );
    await member.context.setOffline(false);
    await expect(
      page.getByText("1 edit wasn’t saved: you can now only view this chart."),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 1, name: `${title} by the admin` }),
    ).toBeVisible();
    await expect(titleField).toBeDisabled();
    const stored = await admin.request.get(path.replace(/^.*\/c\//, "/api/charts/"));
    expect(((await stored.json()) as { chart: { title: string } }).chart.title).toBe(
      `${title} by the admin`,
    );
  } finally {
    await Promise.all([admin.close(), member.context.close()]);
  }
});

test("removal from the workspace closes the open chart, and no further updates reach it", async ({
  browser,
}) => {
  const admin = await adminContext(browser);
  const member = await invite(browser, admin, "viewer");
  try {
    const { title, path } = await createChart(admin);
    const adminPage = await admin.newPage();
    const page = await member.context.newPage();
    const events = watchEvents(page);
    await openChart(adminPage, path, title);
    await openChart(page, path, title, true);

    const removed = await post(admin.request, memberPath(member), {}, "DELETE");
    expect(removed.status()).toBe(204);
    await expect(page.getByRole("heading", { name: ACCESS_DENIED })).toBeVisible({
      timeout: CUTOFF_MS,
    });
    expect(events).toContainEqual({
      name: "access:changed",
      payload: expect.objectContaining({ level: "none" }),
    });

    // The admin keeps editing; nothing more reaches the removed member.
    const seen = events.length;
    await retitle(adminPage, `${title} after removal`);
    await expect(adminPage.getByRole("banner").getByRole("status")).toHaveText("Saved");
    await page.waitForTimeout(500);
    expect(events.slice(seen).filter((event) => event.name === "op:applied")).toEqual([]);
    await expect(page.getByRole("heading", { name: ACCESS_DENIED })).toBeVisible();
  } finally {
    await Promise.all([admin.close(), member.context.close()]);
  }
});

test("removing the override that opened a restricted chart closes it", async ({ browser }) => {
  const admin = await adminContext(browser);
  const member = await invite(browser, admin, "viewer");
  try {
    const { chartId, title, path } = await createChart(admin);
    const access = `/api/charts/${chartId}/access`;
    const granted = await post(
      admin.request,
      access,
      { restricted: true, overrides: [{ userId: member.id, level: "view" }] },
      "PUT",
    );
    expect(granted.status()).toBe(200);
    const page = await member.context.newPage();
    await openChart(page, path, title, true);

    const revoked = await post(admin.request, access, { restricted: true, overrides: [] }, "PUT");
    expect(revoked.status()).toBe(200);
    await expect(page.getByRole("heading", { name: ACCESS_DENIED })).toBeVisible({
      timeout: CUTOFF_MS,
    });
  } finally {
    await Promise.all([admin.close(), member.context.close()]);
  }
});
