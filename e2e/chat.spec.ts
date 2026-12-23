import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, BrowserContext, Locator, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { expect, test } from "./fixtures";

// The workspace chat (COL-02, V-COL-02-1) in two isolated browser contexts: A made the workspace,
// B is a viewer in it.

test.use({ viewport: { width: 1440, height: 900 } });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

let stateA: StorageState;
let stateB: StorageState;
let workspaceId: string;

async function post(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  return request.post(path, { headers: { "x-csrf-token": token }, data });
}

async function register(request: APIRequestContext, displayName: string) {
  const response = await post(request, "/api/auth/register", {
    email: `chat-${randomUUID()}@example.test`,
    displayName,
    password: randomBytes(16).toString("base64url"),
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { user: { id: string } }).user.id;
}

/** Saves a long chat straight in the test database: sending it would take the rate limit minutes. */
async function seedChat(id: string, authorId: string, count: number) {
  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const serverRequire = createRequire(new URL("../apps/server/package.json", import.meta.url));
  const { Client } = serverRequire("pg") as {
    Client: new (options: { connectionString: string | undefined }) => {
      connect: () => Promise<void>;
      query: (text: string, values: unknown[]) => Promise<unknown>;
      end: () => Promise<void>;
    };
  };
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO chat_messages (id, workspace_id, seq, client_msg_id, author_id, body)
       SELECT gen_random_uuid(), $1, n, gen_random_uuid(), $2, 'Earlier message ' || n
       FROM generate_series(1, $3::int) AS n`,
      [id, authorId, count],
    );
    await client.query("UPDATE workspaces SET chat_seq = $2 WHERE id = $1", [id, count]);
  } finally {
    await client.end();
  }
}

test.beforeAll(async ({ browser }) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  try {
    await register(contextA.request, "Admin Ada");
    await register(contextB.request, "Viewer Vi");
    stateA = await contextA.storageState();
    stateB = await contextB.storageState();
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
  }
});

/** A new workspace of A's with B in it as a viewer, both signed in. */
test.beforeEach(async ({ twoContexts: { a, b } }) => {
  await Promise.all([a.context.addCookies(stateA.cookies), b.context.addCookies(stateB.cookies)]);
  const created = await post(a.context.request, "/api/workspaces", { name: "Chat team" });
  workspaceId = ((await created.json()) as { workspace: { id: string } }).workspace.id;
  const invite = await post(a.context.request, `/api/workspaces/${workspaceId}/invites`, {
    role: "viewer",
  });
  const { token } = (await invite.json()) as { token: string };
  expect((await post(b.context.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
});

const chatButton = (page: Page) => page.getByRole("button", { name: /^Chat/ });
const log = (page: Page) => page.getByRole("log", { name: "Messages" });
const box = (page: Page) => page.getByRole("textbox", { name: "Message" });
/** The log has scrolled to its end. */
const fromEnd = (list: Locator) =>
  list.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);

test("members chat live beside the chart, and the messages are there after a reload", async ({
  twoContexts: { a, b },
}, testInfo) => {
  const chart = await post(a.context.request, `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    title: "Visits",
  });
  const { id } = ((await chart.json()) as { chart: { id: string } }).chart;
  await a.page.goto(`/w/${workspaceId}/c/${id}`);
  const drawing = a.page.getByRole("img", { name: /^Bar chart of Visits by Month/ });
  await expect(drawing).toBeVisible();
  const width = (await drawing.boundingBox())?.width;
  await b.page.goto(`/w/${workspaceId}`);

  // The chat takes the inspector's place; the chart stays visible at its size.
  await a.page.getByRole("tab", { name: "Comments" }).click();
  await chatButton(a.page).click();
  await expect(a.page.getByRole("complementary", { name: "Workspace chat" })).toBeVisible();
  await expect(a.page.getByRole("complementary", { name: "Inspector" })).toBeHidden();
  await expect(box(a.page)).toBeFocused();
  expect((await drawing.boundingBox())?.width).toBe(width);

  // B's panel is closed: the button counts what arrives.
  await expect(chatButton(b.page)).toHaveAccessibleName("Chat");
  await box(a.page).fill("Look at March");
  await box(a.page).press("Enter");
  await expect(log(a.page).getByText("Look at March")).toBeVisible();
  await expect(box(a.page)).toHaveValue("");
  await expect(chatButton(b.page)).toHaveAccessibleName("Chat, 1 unread message");
  await chatButton(b.page).click();
  await expect(log(b.page).getByText("Look at March")).toBeVisible();
  await expect(log(b.page).getByText("Admin Ada", { exact: true })).toBeVisible();
  await expect(chatButton(b.page)).toHaveAccessibleName("Chat");

  // B, a viewer, answers with two lines; A sees them live.
  await box(b.page).fill("It dips");
  await box(b.page).press("Shift+Enter");
  await box(b.page).pressSequentially("then recovers");
  await b.page.getByRole("button", { name: "Send" }).click();
  await expect(log(a.page).getByText("It dips\nthen recovers")).toBeVisible();
  await expect(chatButton(a.page)).toHaveAccessibleName("Chat");
  await a.page.screenshot({ path: testInfo.outputPath("chat-panel.png") });
  await expectNoAxeViolations(a.page);

  // Closing brings the inspector back as it was, with focus on the action.
  await a.page.getByRole("button", { name: "Close chat" }).click();
  await expect(chatButton(a.page)).toBeFocused();
  await expect(a.page.getByRole("tab", { name: "Comments" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Starting a comment on the chart needs the inspector, so it takes the place back.
  await chatButton(a.page).click();
  await expect(a.page.getByRole("complementary", { name: "Inspector" })).toBeHidden();
  await a.page.getByRole("button", { name: "Comment", exact: true }).click();
  const plot = a.page.getByRole("application", { name: "Chart values" });
  await plot.focus();
  await a.page.keyboard.press("ArrowRight");
  await expect(plot.locator("[aria-live]")).toHaveText(/^Month: /);
  await a.page.keyboard.press("Enter");
  await expect(a.page.getByRole("form", { name: "New comment" })).toBeVisible();
  await expect(a.page.getByRole("complementary", { name: "Workspace chat" })).toHaveCount(0);
  await chatButton(a.page).click();

  // The open panel stays open on another page of the workspace, and the draft with it.
  await box(a.page).fill("Unsent draft");
  await a.page.getByRole("link", { name: "Datasets" }).click();
  await expect(a.page.getByRole("heading", { level: 1, name: "Datasets" })).toBeVisible();
  await expect(log(a.page).getByText("Look at March")).toBeVisible();
  await expect(box(a.page)).toHaveValue("Unsent draft");

  await Promise.all([a.page.reload(), b.page.reload()]);
  for (const page of [a.page, b.page]) {
    await chatButton(page).click();
    await expect(log(page).getByRole("listitem")).toHaveCount(2);
    await expect(log(page).getByText("Look at March")).toBeVisible();
    await expect(log(page).getByText("It dips\nthen recovers")).toBeVisible();
  }
});

test("scrolling up pages in older messages, and a new one does not move the reader", async ({
  twoContexts: { a, b },
}) => {
  const me = await a.context.request.get("/api/auth/me");
  const authorId = ((await me.json()) as { user: { id: string } }).user.id;
  await seedChat(workspaceId, authorId, 170);
  await Promise.all([a.page.goto(`/w/${workspaceId}`), b.page.goto(`/w/${workspaceId}`)]);
  await chatButton(b.page).click();
  const list = log(b.page);
  await expect(list.getByRole("listitem")).toHaveCount(100);
  await expect(list.getByText("Earlier message 170", { exact: true })).toBeInViewport();

  await list.hover();
  await b.page.mouse.wheel(0, -100_000);
  await expect(list.getByRole("listitem")).toHaveCount(150);
  // What was at the top before the page went in is still in view.
  await expect(list.getByText("Earlier message 71", { exact: true })).toBeInViewport();
  await b.page.mouse.wheel(0, -100_000);
  await expect(list.getByRole("listitem")).toHaveCount(170);
  await expect(b.page.getByRole("button", { name: /older messages/ })).toHaveCount(0);

  await b.page.mouse.wheel(0, -100_000);
  await expect(list.getByText("Earlier message 1", { exact: true })).toBeInViewport();
  await chatButton(a.page).click();
  await box(a.page).fill("Fresh news");
  await box(a.page).press("Enter");
  await expect(list.getByText("Fresh news")).toBeAttached();
  await expect(list.getByText("Earlier message 1", { exact: true })).toBeInViewport();
  await b.page.getByRole("button", { name: "New messages" }).click();
  await expect(list.getByText("Fresh news")).toBeInViewport();
  await expect.poll(() => fromEnd(list)).toBeLessThan(2);
  await expect(b.page.getByRole("button", { name: "New messages" })).toHaveCount(0);
});

test("keeps a message over the limit to try again, and stops at 2,000 characters", async ({
  twoContexts: { a },
}) => {
  // An account of its own: the limit also counts what A sent in the tests before.
  await a.context.clearCookies();
  await register(a.context.request, "Quick Quinn");
  const created = await post(a.context.request, "/api/workspaces", { name: "Quick chat" });
  const { workspace } = (await created.json()) as { workspace: { id: string } };
  await a.page.goto(`/w/${workspace.id}`);
  await chatButton(a.page).click();
  await expect(a.page.getByText("No messages yet")).toBeVisible();
  // Typing cannot pass the limit; the server refuses a longer message too (chat.test.ts).
  await box(a.page).fill("x".repeat(1999));
  await box(a.page).pressSequentially("yz");
  await expect(box(a.page)).toHaveValue(`${"x".repeat(1999)}y`);

  for (const text of ["one", "two", "three", "four", "five", "six"]) {
    await box(a.page).fill(text);
    await box(a.page).press("Enter");
  }
  const refused = log(a.page).getByRole("listitem").filter({ hasText: "six" });
  await expect(refused.getByRole("alert")).toContainText("sending messages too quickly");
  await expect(log(a.page).getByRole("listitem")).toHaveCount(6);
  // Once 10 seconds have passed since the first message, the same one goes through.
  await expect(async () => {
    await refused.getByRole("button", { name: "Try again" }).click({ timeout: 1000 });
    await expect(refused.locator("time")).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 20_000, intervals: [2000] });
  await a.page.reload();
  await chatButton(a.page).click();
  await expect(log(a.page).getByRole("listitem")).toHaveCount(6);
});

test("closes at once for a removed member", async ({ twoContexts: { a, b } }) => {
  await Promise.all([a.page.goto(`/w/${workspaceId}`), b.page.goto(`/w/${workspaceId}`)]);
  await Promise.all([chatButton(a.page).click(), chatButton(b.page).click()]);
  await box(b.page).fill("Hello");
  await box(b.page).press("Enter");
  await expect(log(a.page).getByText("Hello")).toBeVisible();

  const members = await a.context.request.get(`/api/workspaces/${workspaceId}/members`);
  const vi = (
    (await members.json()) as { members: { userId: string; displayName: string }[] }
  ).members.find((member) => member.displayName === "Viewer Vi");
  const csrf = await a.context.request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const removed = await a.context.request.delete(
    `/api/workspaces/${workspaceId}/members/${vi?.userId ?? ""}`,
    { headers: { "x-csrf-token": token } },
  );
  expect(removed.status()).toBe(204);
  await expect(b.page.getByText("You no longer have access to this chat.")).toBeVisible();
  await expect(box(b.page)).toHaveCount(0);
});

test("opens as a sheet from a labeled action on a phone", async ({
  twoContexts: { a },
}, testInfo) => {
  await a.page.setViewportSize({ width: 390, height: 844 });
  await a.page.goto(`/w/${workspaceId}`);
  await expect(chatButton(a.page)).toHaveText("Chat");
  // The whole action is in view, not cut off by the row it shares with the sections.
  await expect(chatButton(a.page)).toBeInViewport({ ratio: 1 });
  await chatButton(a.page).click();
  const sheet = a.page.getByRole("dialog", { name: "Workspace chat" });
  await box(a.page).fill("From my phone");
  await sheet.getByRole("button", { name: "Send" }).click();
  await expect(log(a.page).getByText("From my phone")).toBeVisible();
  await a.page.screenshot({ path: testInfo.outputPath("chat-phone.png") });
  await expectNoAxeViolations(a.page);
  await a.page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(chatButton(a.page)).toBeFocused();
});
