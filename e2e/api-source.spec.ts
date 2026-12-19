import { randomBytes, randomInt } from "node:crypto";
import { createServer, type Server } from "node:http";
import type {
  APIRequestContext,
  Browser,
  BrowserContext,
  Locator,
  Page,
  TestInfo,
} from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Public API sources (V-DATA-05-1, V-DATA-06-1 UI part, V-DATA-07-1, V-DATA-07-2, V-UX-01-1): an
// editor connects exchange rates and weather in the import wizard, charts them, and refreshes
// while a viewer has the chart open. The server calls the mock below instead of the real
// providers (`TEST_API_ORIGIN` in scripts/e2e-server.js).

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

const MOCK_PORT = 3101;
type Mode = "ok" | "error" | "empty";

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** The mock provider: rates up to `lastDay`, none for ZWG, and weather for any range. */
const mock = { mode: "ok" as Mode, lastDay: day(-2), requests: 0 };
let server: Server;

function ratesBody(url: URL) {
  const query = (name: string) => url.searchParams.get(name) ?? "";
  const quotes = query("quotes")
    .split(",")
    .filter((quote) => quote !== "ZWG");
  const rates: object[] = [];
  const last = query("to") < mock.lastDay ? query("to") : mock.lastDay;
  let date = query("from");
  if (query("group") === "month") date = `${date.slice(0, 7)}-01`;
  while (date <= last) {
    for (const [index, quote] of quotes.entries()) {
      // Each date and currency has its own rate, so a wrong row or column shows.
      const rate = Number(`${index + 1}.${date.slice(5, 7)}${date.slice(8)}`);
      rates.push({ date, base: query("base"), quote, rate });
    }
    const next = new Date(`${date}T00:00:00Z`);
    if (query("group") === "month") next.setUTCMonth(next.getUTCMonth() + 1);
    else next.setUTCDate(next.getUTCDate() + 1);
    date = next.toISOString().slice(0, 10);
  }
  return rates;
}

function weatherBody(url: URL) {
  const start = Date.parse(`${url.searchParams.get("start_date") ?? ""}T00:00:00Z`);
  const end = Date.parse(`${url.searchParams.get("end_date") ?? ""}T00:00:00Z`);
  const time: string[] = [];
  for (let at = start; at <= end; at += 86_400_000) {
    time.push(new Date(at).toISOString().slice(0, 10));
  }
  const variables = (url.searchParams.get("daily") ?? "").split(",");
  return {
    daily_units: Object.fromEntries(variables.map((name) => [name, "°C"])),
    daily: {
      time,
      ...Object.fromEntries(variables.map((name) => [name, time.map((_, index) => index + 0.5)])),
    },
  };
}

test.beforeAll(async () => {
  server = createServer((req, res) => {
    mock.requests += 1;
    const url = new URL(req.url ?? "/", "http://mock");
    const status = mock.mode === "error" ? 500 : 200;
    const rates = url.pathname === "/v2/rates";
    const body =
      mock.mode === "error"
        ? { message: "down" }
        : mock.mode === "empty"
          ? []
          : rates
            ? ratesBody(url)
            : weatherBody(url);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(MOCK_PORT, "127.0.0.1", resolve);
  });
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test.beforeEach(() => {
  mock.mode = "ok";
  mock.lastDay = day(-2);
});

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

async function csrf(request: APIRequestContext) {
  const response = await request.get("/api/auth/csrf");
  return ((await response.json()) as { token: string }).token;
}

async function post(request: APIRequestContext, path: string, data: object) {
  return request.post(path, { headers: { "x-csrf-token": await csrf(request) }, data });
}

/** A new member of the shared workspace with `role`, invited by the shared admin account. */
async function newMember(browser: Browser, role: "editor" | "viewer"): Promise<StorageState> {
  const workspaceId = sharedWorkspacePath().split("/").at(-1) ?? "";
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const member = await browser.newContext();
  try {
    const invite = await post(admin.request, `/api/workspaces/${workspaceId}/invites`, { role });
    expect(invite.status()).toBe(201);
    const { token } = (await invite.json()) as { token: string };
    const registered = await post(member.request, "/api/auth/register", {
      email: `api-${role}-${randomBytes(6).toString("hex")}@example.test`,
      displayName: `API ${role}`,
      password: randomBytes(16).toString("base64url"),
    });
    expect(registered.status()).toBe(201);
    expect((await post(member.request, `/api/invites/${token}/accept`, {})).ok()).toBe(true);
    return await member.storageState();
  } finally {
    await Promise.all([admin.close(), member.close()]);
  }
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

/** Opens the wizard's Public API form. */
async function openApiForm(page: Page): Promise<{ wizard: Locator; form: Locator }> {
  await page.goto(`${sharedWorkspacePath()}/datasets`);
  await page.getByRole("button", { name: "Import data" }).click();
  const wizard = page.getByRole("region", { name: "Import data" });
  await wizard.getByRole("radio", { name: /Public API/ }).check();
  return { wizard, form: wizard.getByRole("form", { name: "Public API" }) };
}

const sourceStatus = (page: Page) => page.getByRole("region", { name: "Data source" });

/** The values of one column of the chart's data grid, top to bottom. */
async function gridValues(page: Page, column: string): Promise<string[]> {
  return page
    .getByRole("textbox", { name: new RegExp(`^${column}, `) })
    .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
}

const shownDay = (page: Page, date: string) =>
  page.evaluate(
    (iso) =>
      new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(
        new Date(`${iso}T00:00:00Z`),
      ),
    date,
  );

test("exchange rates: connect, then refresh and fail in front of a viewer", async ({
  browser,
}, testInfo) => {
  const [editorState, viewerState] = [
    await newMember(browser, "editor"),
    await newMember(browser, "viewer"),
  ];
  const editor = await browser.newContext({ storageState: editorState });
  const viewer = await browser.newContext({ storageState: viewerState });
  const [a, b] = [await editor.newPage(), await viewer.newPage()];
  try {
    const { wizard, form } = await openApiForm(a);
    const before = mock.requests;

    // Field errors next to their fields, with everything entered kept and nothing requested.
    await form.getByLabel("Start date").fill(day(-500));
    await form.getByRole("button", { name: "Create dataset" }).click();
    await expect(form.getByLabel("End date")).toHaveAccessibleDescription(
      /Choose a range of at most 1 year\./,
    );
    expect(mock.requests).toBe(before);

    // No rates at all: its own message, and nothing is created.
    await form.getByLabel("Start date").fill(day(-5));
    // The response cache outlives a test run, so each run asks for rates no earlier one did.
    const bases = ["EUR", "CHF", "JPY", "SEK", "NOK", "DKK", "PLN", "CAD", "AUD", "INR"];
    await form.getByLabel("Base currency").selectOption(bases[randomInt(bases.length)] ?? "EUR");
    await form.getByLabel("End date").fill(day(randomInt(30, 330)));
    mock.mode = "empty";
    await form.getByRole("button", { name: "Create dataset" }).click();
    await expect(form.getByRole("alert")).toHaveText(
      "Nothing was created. The provider has no rates for these currencies and dates.",
    );

    // Some currencies without rates: the others are kept, and the missing one is named.
    mock.mode = "ok";
    const name = `Rates ${randomBytes(4).toString("hex")}`;
    await form.getByLabel("Add a quote currency").selectOption("ZWG");
    await expect(form.getByRole("alert")).toHaveCount(0);
    await form.getByLabel("Dataset name (optional)").fill(name);
    await expectNoAxeViolations(a);
    await attachScreenshot(a, testInfo, "rates form");
    await form.getByRole("button", { name: "Create dataset" }).click();
    await expect(
      wizard.getByRole("heading", { name: "Dataset created, with some currencies missing" }),
    ).toBeFocused();
    await expect(wizard).toContainText("No rates were returned for ZWG in these dates.");
    await expect(wizard).toContainText(`Latest date in the data: ${await shownDay(a, day(-2))}`);
    await expectNoAxeViolations(a);
    await attachScreenshot(a, testInfo, "rates result");

    // The viewer opens the same chart.
    await wizard.getByRole("button", { name: "Create chart" }).click();
    await a.waitForURL(/\/c\//);
    await b.goto(a.url());
    for (const page of [a, b]) {
      await expect(sourceStatus(page)).toContainText(
        `Latest date in the data: ${await shownDay(page, day(-2))}`,
      );
      await expect.poll(() => gridValues(page, "Date")).toHaveLength(4);
    }
    await expect(sourceStatus(b).getByRole("button")).toHaveCount(0);

    // A new day is published: one click shows it in both browsers, despite the 6-hour cache.
    mock.lastDay = day(-1);
    await sourceStatus(a).getByRole("button", { name: "Refresh" }).click();
    for (const page of [a, b]) {
      await expect(sourceStatus(page)).toContainText(
        `Latest date in the data: ${await shownDay(page, day(-1))}`,
      );
      await expect.poll(() => gridValues(page, "Date")).toContain(day(-1));
    }
    const rates = await gridValues(b, "USD");
    expect(rates).toHaveLength(5);

    // Nothing new: both see the later check, over the same data.
    const checkedAt = (page: Page) =>
      sourceStatus(page).getByRole("status").locator("time").getAttribute("datetime");
    const previous = await checkedAt(b);
    await sourceStatus(a).getByRole("button", { name: "Refresh" }).click();
    await expect(sourceStatus(a)).toContainText("The provider had no new data.");
    await expect.poll(() => checkedAt(b)).not.toBe(previous);
    expect(await checkedAt(b)).toBe(await checkedAt(a));
    expect(await gridValues(b, "USD")).toEqual(rates);
    await attachScreenshot(a, testInfo, "refresh unchanged");

    // The provider fails: both keep the data and say so; only the editor can retry.
    mock.mode = "error";
    mock.lastDay = day(0);
    await sourceStatus(a).getByRole("button", { name: "Refresh" }).click();
    for (const page of [a, b]) {
      const alert = sourceStatus(page).getByRole("alert");
      await expect(alert).toContainText(
        "Refresh failed. The provider answered with an error (HTTP 500).",
      );
      await expect(alert).toContainText("Still showing the data from the last successful refresh.");
      expect(await gridValues(page, "USD")).toEqual(rates);
    }
    await expect(sourceStatus(b).getByRole("button")).toHaveCount(0);
    await expectNoAxeViolations(a);
    await expectNoAxeViolations(b);
    await attachScreenshot(a, testInfo, "refresh failed editor");
    await attachScreenshot(b, testInfo, "refresh failed viewer");

    // Someone opening the chart later is told as well.
    await b.reload();
    await expect(sourceStatus(b).getByRole("alert")).toContainText("Refresh failed.");

    mock.mode = "ok";
    await sourceStatus(a).getByRole("button", { name: "Retry" }).click();
    for (const page of [a, b]) {
      await expect.poll(() => gridValues(page, "Date")).toContain(day(0));
      await expect(sourceStatus(page).getByRole("alert")).toHaveCount(0);
    }
    await expect(sourceStatus(a).getByRole("button", { name: "Refresh" })).toBeVisible();
  } finally {
    await Promise.all([editor.close(), viewer.close()]);
  }
});

test("monthly rates explain their dates, and a copy can be edited", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({ storageState: await newMember(browser, "editor") });
  const page = await context.newPage();
  try {
    const { wizard, form } = await openApiForm(page);
    const start = `${day(-70).slice(0, 7)}-15`;
    await form.getByLabel("Start date").fill(start);
    await form.getByLabel("One rate per").selectOption("month");
    await expect(form.getByLabel("One rate per")).toHaveAccessibleDescription(
      /the first date can be before the start date you chose/,
    );
    const name = `Monthly ${randomBytes(4).toString("hex")}`;
    await form.getByLabel("Dataset name (optional)").fill(name);
    await form.getByRole("button", { name: "Create dataset" }).click();
    await expect(wizard.getByRole("heading", { name: "Dataset created" })).toBeFocused();
    await wizard.getByRole("link", { name: "Open dataset" }).click();

    // Frankfurter's own label is kept: the first of the month, before the start date.
    const view = page.getByRole("region", { name, exact: true });
    await expect(view.getByRole("cell", { name: `${start.slice(0, 7)}-01` })).toBeVisible();
    await expect(sourceStatus(page)).toContainText("(the start of its month)");
    await expect(sourceStatus(page)).toContainText(
      "Each rate is dated by the first day of its week (Monday) or month",
    );
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "dataset view");

    // Refresh works from here too, and keeps the rows on screen.
    await sourceStatus(page).getByRole("button", { name: "Refresh" }).click();
    await expect(sourceStatus(page).getByRole("button", { name: "Refresh" })).toBeFocused();
    await expect(sourceStatus(page).getByRole("alert")).toHaveCount(0);

    await page.getByRole("button", { name: "Duplicate as editable" }).click();
    await expect(page.getByRole("heading", { name: `${name} (copy)` })).toBeVisible();
    await expect(sourceStatus(page)).toHaveCount(0);

    // The copy's cells can be edited on a chart.
    await page.getByRole("link", { name: "Back to datasets" }).click();
    await page.getByRole("button", { name: `Create chart from ${name} (copy)` }).click();
    await page.waitForURL(/\/c\//);
    const cell = page.getByRole("textbox", { name: /^USD, / }).first();
    await cell.fill("9.5");
    await cell.press("Enter");
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("textbox", { name: /^USD, / }).first()).toHaveValue("9.5");
  } finally {
    await context.close();
  }
});

test("weather: pick a city, fix an error, and connect", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ storageState: await newMember(browser, "editor") });
  const page = await context.newPage();
  try {
    const { wizard, form } = await openApiForm(page);
    await form.getByLabel("Data", { exact: true }).selectOption("open_meteo");
    await form.getByLabel("City").selectOption("Tokyo");
    await expect(form.getByLabel("Latitude")).toHaveValue("35.68");
    await form.getByLabel("Latitude").fill("91");
    await expect(form.getByLabel("City")).toHaveValue("");
    await form.getByRole("button", { name: "Create dataset" }).click();
    await expect(form.getByLabel("Latitude")).toHaveAccessibleDescription(
      "Latitude must be between −90 and 90.",
    );
    await form.getByLabel("City").selectOption("Tokyo");
    await expect(form.getByText("Latitude must be between")).toHaveCount(0);
    await form.getByLabel("Start date").fill(day(-6));
    await form.getByLabel("End date").fill(day(0));
    await expectNoAxeViolations(page);
    await attachScreenshot(page, testInfo, "weather form");
    await form.getByRole("button", { name: "Create dataset" }).click();
    await expect(wizard.getByRole("heading", { name: "Dataset created" })).toBeFocused();
    await expect(wizard).toContainText(
      `7 rows and 4 columns in “Weather in Tokyo, ${day(-6)} to ${day(0)}”.`,
    );
  } finally {
    await context.close();
  }
});
