import { randomInt } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { BrowserContext, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Looking closer at a chart (V-EXP-01-1, V-EXP-02-1): zooming with the wheel, a drag, the slider,
// and the toolbar stays in one browser and is never sent; tooltips give the series, value, and
// unit on hover, from the keyboard, and on a tap. The weather comes from a mock of Open-Meteo
// (`TEST_API_ORIGIN` in scripts/e2e-server.js).

test.use({
  storageState: SIGNED_IN_STATE,
  viewport: { width: 1440, height: 900 },
  reducedMotion: "reduce",
});

const DAYS = 31;
/** How many days of October the provider has so far. */
let served = DAYS;
const START = Date.UTC(2026, 9, 1);
const date = (index: number) => new Date(START + index * 86_400_000).toISOString().slice(0, 10);
let server: Server;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const variables = (url.searchParams.get("daily") ?? "").split(",");
    const time = Array.from({ length: served }, (_, index) => date(index));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        daily_units: Object.fromEntries(variables.map((name) => [name, "°C"])),
        // Day N has N + 10.5 °C, so a value tells which day it is from.
        daily: {
          time,
          ...Object.fromEntries(variables.map((name) => [name, time.map((_, i) => i + 10.5)])),
        },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(3101, "127.0.0.1", resolve);
  });
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function post(page: Page, path: string, data: object) {
  const csrf = await page.request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const response = await page.request.post(path, { headers: { "x-csrf-token": token }, data });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as { chart: { id: string }; dataset: { id: string } };
}

const workspaceApi = () => `/api/workspaces/${sharedWorkspacePath().split("/").at(-1) ?? ""}`;

/** Opens a new chart of October's maximum temperatures, one bar, point, or line per day. */
async function openWeather(page: Page, type: "bar" | "line"): Promise<string> {
  // The response cache outlives a test run, so each chart asks for a place no earlier one did.
  const longitude = randomInt(-17_900, 17_900) / 100;
  const { dataset } = await post(page, `${workspaceApi()}/api-sources`, {
    provider: "open_meteo",
    params: {
      latitude: 51.51,
      longitude,
      place: "London",
      startDate: date(0),
      endDate: date(DAYS - 1),
      daily: ["temperature_2m_max"],
    },
  });
  const { chart } = await post(page, `${workspaceApi()}/charts`, { type, datasetId: dataset.id });
  const url = `${sharedWorkspacePath()}/c/${chart.id}`;
  await page.goto(url);
  const inspector = page.getByRole("complementary", { name: "Inspector" });
  await inspector.getByLabel("X field").selectOption({ label: "Date" });
  await inspector.getByLabel("Max temperature").check();
  await expect(page.getByRole("img", { name: /of Max temperature by Date/ })).toBeVisible();
  await expect(page.getByRole("banner").getByRole("status")).toHaveText("Saved");
  return url;
}

const plot = (page: Page) => page.getByRole("application", { name: "Chart values" });
const tooltip = (page: Page) => page.locator(".chart-tooltip");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** The first day in view, read with the keyboard: the chart itself is only pixels. */
async function firstDay(page: Page): Promise<number> {
  await plot(page).press("Escape");
  await plot(page).press("ArrowRight");
  const text = await plot(page).locator("[aria-live]").textContent();
  const day = /^Date: 2026-10-(\d\d)\. Max temperature: /.exec(text ?? "")?.[1];
  return Number(day);
}

/**
 * Every day in view: as the zoom group says it, without moving the view, or, with all of the
 * chart in view, read with the arrow keys.
 */
async function daysInView(page: Page): Promise<number[]> {
  const shown = await page.locator(".chart-zoom-shown").textContent();
  const ends = /^Showing 2026-10-(\d\d) to 2026-10-(\d\d)\.$/.exec(shown ?? "");
  if (ends !== null) {
    const [from, to] = [Number(ends[1]), Number(ends[2])];
    // The keyboard starts at the first day in view.
    expect(await firstDay(page)).toBe(from);
    return Array.from({ length: to - from + 1 }, (_, index) => from + index);
  }
  const days = [await firstDay(page)];
  for (;;) {
    await plot(page).press("ArrowRight");
    const text = await plot(page).locator("[aria-live]").textContent();
    const day = Number(/^Date: 2026-10-(\d\d)\./.exec(text ?? "")?.[1]);
    if (day === days.at(-1)) return days;
    days.push(day);
  }
}

const scrollTop = (page: Page) => page.evaluate(() => document.documentElement.scrollTop);

/** The chart as drawn, once its tooltip, which closes after a short delay, is gone. */
async function picture(page: Page): Promise<Buffer> {
  await plot(page).press("Escape");
  await expect(tooltip(page)).toBeHidden();
  return page.locator(".chart-canvas").screenshot();
}

/** A place in the chart's box, as fractions of its width and height. */
async function at(page: Page, x: number, y: number) {
  const box = await page.locator(".chart-canvas").boundingBox();
  if (box === null) throw new Error("no chart");
  return { x: box.x + box.width * x, y: box.y + box.height * y, box };
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.locator(".chart-editor").screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

function consoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return errors;
}

test("zoom and pan stay in one browser, and survive a collaborator's edit", async ({
  page,
  browser,
}, testInfo) => {
  const errors = consoleErrors(page);
  // Everything the page sends over its socket, except the heartbeat.
  const sent: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      if (!/^[23]$/.test(String(payload))) sent.push(String(payload));
    }),
  );
  const url = await openWeather(page, "bar");
  const other = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const b = await other.newPage();
    await b.goto(url);
    await expect(b.getByRole("img", { name: /of Max temperature by Date/ })).toBeVisible();
    expect(await firstDay(b)).toBe(1);
    const before = await picture(b);
    sent.length = 0;

    expect(await firstDay(page)).toBe(1);
    await expect(button(page, "Reset zoom")).toHaveAttribute("aria-disabled", "true");
    await expect(button(page, "Zoom out")).toHaveAttribute("aria-disabled", "true");

    // The wheel scrolls the page past the chart, until the viewer chooses to zoom with it.
    await page.evaluate(() => window.scrollTo(0, 0));
    let middle = await at(page, 0.5, 0.4);
    await page.mouse.move(middle.x, middle.y);
    await page.mouse.wheel(0, 150);
    await expect.poll(() => scrollTop(page)).toBe(150);
    await page.mouse.wheel(0, -100);
    await expect.poll(() => scrollTop(page)).toBe(50);
    await expect(button(page, "Reset zoom")).toHaveAttribute("aria-disabled", "true");

    // With it on, the wheel zooms in around the pointer and the page stays; a drag to the left
    // then shows later days.
    const wheel = button(page, "Zoom with wheel");
    await expect(wheel).toHaveAttribute("aria-pressed", "false");
    await wheel.press("Space");
    await expect(wheel).toHaveAttribute("aria-pressed", "true");
    const stays = await scrollTop(page);
    middle = await at(page, 0.5, 0.4);
    await page.mouse.move(middle.x, middle.y);
    for (let turn = 0; turn < 6; turn += 1) await page.mouse.wheel(0, -200);
    await expect(button(page, "Reset zoom")).not.toHaveAttribute("aria-disabled", "true");
    expect(await scrollTop(page)).toBe(stays);
    const wheeled = await firstDay(page);
    expect(wheeled).toBeGreaterThan(1);
    await drag(page, middle, await at(page, 0.3, 0.4));
    const panned = await firstDay(page);
    expect(panned).toBeGreaterThan(wheeled);
    await attachScreenshot(page, testInfo, "zoomed bar chart");

    // A change by the other person redraws the chart but leaves this view alone.
    await b.getByLabel("Show legend").uncheck();
    await expect(page.getByLabel("Show legend")).not.toBeChecked();
    expect(await firstDay(page)).toBe(panned);
    await b.getByLabel("Show legend").check();
    await expect(page.getByLabel("Show legend")).toBeChecked();

    // The keyboard: reset, in twice to the middle of the month, out twice to all of it.
    await button(page, "Reset zoom").press("Enter");
    await expect(button(page, "Reset zoom")).toBeFocused();
    expect(await firstDay(page)).toBe(1);
    await button(page, "Zoom in").press("Enter");
    await button(page, "Zoom in").press("Enter");
    expect(await daysInView(page)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    await button(page, "Zoom out").press("Enter");
    await button(page, "Zoom out").press("Enter");
    await expect(button(page, "Zoom out")).toHaveAttribute("aria-disabled", "true");
    expect(await firstDay(page)).toBe(1);

    // The slider's right handle, at the end of the plot, dragged to the middle: the last day in
    // view, under the pointer near the right edge, is then one from the middle of the month.
    const { box } = await at(page, 0, 0);
    const sliderY = box.y + box.height - 18;
    const end = box.x + box.width - 24;
    await drag(page, { x: end, y: sliderY }, { x: box.x + box.width / 2, y: sliderY });
    await expect(button(page, "Reset zoom")).not.toHaveAttribute("aria-disabled", "true");
    expect(await firstDay(page)).toBe(1);
    await page.mouse.move(end - 20, box.y + box.height * 0.6);
    await expect(tooltip(page)).toContainText(/^Date: 2026-10-1[3-7]/);
    await page.mouse.move(0, 0);
    await expectNoAxeViolations(page);

    // Nothing was sent, and the other browser still shows what it did.
    expect(sent).toEqual([]);
    expect(await firstDay(b)).toBe(1);
    expect((await picture(b)).equals(before)).toBe(true);
    await expect(button(b, "Reset zoom")).toHaveAttribute("aria-disabled", "true");

    // Not saved either.
    await page.reload();
    await expect(page.getByRole("img", { name: /of Max temperature by Date/ })).toBeVisible();
    expect(await firstDay(page)).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await other.close();
  }
});

test("the same data stays in view when a refresh or a collaborator adds more", async ({
  page,
  browser,
}) => {
  served = 20;
  const other = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const url = await openWeather(page, "bar");
    const b = await other.newPage();
    await b.goto(url);

    // Zoomed into some days of the twenty there are; then the provider has the whole month.
    await button(page, "Zoom in").press("Enter");
    const days = await daysInView(page);
    expect(days.length).toBeGreaterThan(5);
    expect(days.length).toBeLessThan(15);
    served = DAYS;
    await b.getByRole("button", { name: "Refresh", exact: true }).click();
    const lastDate = page.getByRole("textbox", { name: /^Date, / }).last();
    await expect(lastDate).toHaveValue("2026-10-31");
    expect(await daysInView(page)).toEqual(days);

    // The provider takes back the later days: cut to what is left, then reset with none left.
    served = (days[0] ?? 0) + 2;
    await b.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(lastDate).toHaveValue(date(served - 1));
    expect(await daysInView(page)).toEqual(days.slice(0, 3));
    served = (days[0] ?? 0) - 1;
    await b.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(lastDate).toHaveValue(date(served - 1));
    await expect(button(page, "Reset zoom")).toHaveAttribute("aria-disabled", "true");
    expect(await firstDay(page)).toBe(1);
    served = DAYS;
    await b.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(lastDate).toHaveValue("2026-10-31");
    expect(await daysInView(page)).toHaveLength(DAYS);

    // A collaborator's new row before the months in view moves them along the axis, not away.
    const { chart } = await post(page, `${workspaceApi()}/charts`, { type: "bar" });
    for (const each of [page, b]) {
      await each.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
      await expect(each.getByRole("img", { name: /^Bar chart/ })).toBeVisible();
    }
    const spoken = plot(page).locator("[aria-live]");
    await button(page, "Zoom in").press("Enter");
    await plot(page).press("Escape");
    await plot(page).press("ArrowRight");
    await expect(spoken).toHaveText(/^Month: February\./);
    await b
      .getByRole("button", { name: /^Insert (a )?row (below|after)/ })
      .first()
      .click();
    await expect(page.getByRole("textbox", { name: /^Month, / })).toHaveCount(5);
    await plot(page).press("Escape");
    await plot(page).press("ArrowRight");
    await expect(spoken).toHaveText(/^Month: February\./);
    await plot(page).press("ArrowRight");
    await expect(spoken).toHaveText(/^Month: March\./);
    // April was out of view: the keys bring it in, and say so (D53).
    await plot(page).press("ArrowRight");
    await expect(spoken).toHaveText(/^Month: April\. .*The zoomed view moved to show it\.$/);
  } finally {
    served = DAYS;
    await other.close();
  }
});

test("tooltips name the series, value, and unit for the mouse and the keyboard", async ({
  page,
}, testInfo) => {
  const errors = consoleErrors(page);
  await openWeather(page, "bar");

  // A bar near the right edge, just above the axis.
  const bar = await at(page, 0.9, 0.7);
  await page.mouse.move(bar.x, bar.y);
  await expect(tooltip(page)).toContainText("Date: 2026-10-");
  await expect(tooltip(page).locator(".chart-tooltip-name")).toHaveText("Max temperature");
  await expect(tooltip(page).locator(".chart-tooltip-value")).toHaveText(/^\d\d\.5 °C$/);
  await expect(tooltip(page).locator(".chart-tooltip-value")).toHaveCSS(
    "font-variant-numeric",
    "tabular-nums",
  );
  await attachScreenshot(page, testInfo, "bar tooltip");
  await page.mouse.move(0, 0);

  // Tabbing in reads the first bar; the arrow keys go on, and Escape closes the tooltip.
  // The data source's Refresh button is the last control before the chart.
  await button(page, "Refresh").focus();
  await page.keyboard.press("Tab");
  await expect(plot(page)).toBeFocused();
  await expect(tooltip(page)).toHaveText("Date: 2026-10-01Max temperature10.5 °C");
  await page.keyboard.press("ArrowRight");
  await expect(tooltip(page)).toHaveText("Date: 2026-10-02Max temperature11.5 °C");
  await expect(plot(page).locator("[aria-live]")).toHaveText(
    "Date: 2026-10-02. Max temperature: 11.5 °C",
  );
  await expectNoAxeViolations(page);
  await page.keyboard.press("Escape");
  await expect(tooltip(page)).toBeHidden();

  // A line is read anywhere at its category, not only on a point.
  await page.getByLabel("Chart type").selectOption("line");
  await expect(page.getByRole("img", { name: /^Line chart/ })).toBeVisible();
  const line = await at(page, 0.5, 0.2);
  await page.mouse.move(line.x, line.y);
  await expect(tooltip(page)).toHaveText(/^Date: 2026-10-1\dMax temperature2\d\.5 °C$/);
  await page.mouse.move(0, 0);
  await plot(page).press("Escape");
  await plot(page).press("ArrowRight");
  await expect(tooltip(page)).toHaveText("Date: 2026-10-01Max temperature10.5 °C");

  // A heatmap cell and a scatter point of the Sample data, which has no units.
  for (const [type, hovered, first] of [
    ["heatmap", /^\S+ · \S+Visits\d+$/, /^January · \S+Visits\d+$/],
    ["scatter", null, /^Sign-upsVisits\d+Sign-ups\d+$/],
  ] as const) {
    const { chart } = await post(page, `${workspaceApi()}/charts`, { type });
    await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
    await expect(page.locator(".chart-canvas canvas").first()).toBeVisible();
    if (hovered !== null) {
      const cell = await at(page, 0.3, 0.2);
      await page.mouse.move(cell.x, cell.y);
      await expect(tooltip(page)).toHaveText(hovered);
      await page.mouse.move(0, 0);
    }
    await plot(page).press("Escape");
    await plot(page).press("ArrowRight");
    await expect(tooltip(page)).toHaveText(first);
    await button(page, "Zoom in").click();
    await expect(button(page, "Reset zoom")).not.toHaveAttribute("aria-disabled", "true");
    await plot(page).press("ArrowRight");
    await attachScreenshot(page, testInfo, `${type} zoomed with tooltip`);
    await expectNoAxeViolations(page);
  }
  expect(errors).toEqual([]);
});

test("on a phone, a tap opens the tooltip, a pinch zooms, and a swipe scrolls the page", async ({
  page: desktop,
  browser,
}, testInfo) => {
  const url = await openWeather(desktop, "bar");
  const phone: BrowserContext = await browser.newContext({
    storageState: SIGNED_IN_STATE,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  try {
    const page = await phone.newPage();
    await page.goto(url);
    await page.locator(".chart-canvas canvas").first().scrollIntoViewIfNeeded();
    const bar = await at(page, 0.85, 0.7);
    await page.touchscreen.tap(bar.x, bar.y);
    await expect(tooltip(page).locator(".chart-tooltip-value")).toHaveText(/^\d\d\.5 °C$/);
    await attachScreenshot(page, testInfo, "phone tooltip");
    for (const name of ["Zoom in", "Zoom out", "Reset zoom"]) {
      const box = await button(page, name).boundingBox();
      expect(Math.min(box?.width ?? 0, box?.height ?? 0), name).toBeGreaterThanOrEqual(44);
    }

    // A vertical swipe over the whole chart scrolls the page instead of being taken as a pan.
    const cdp = await phone.newCDPSession(page);
    const scrolled = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("*")].reduce((sum, e) => sum + e.scrollTop, 0),
      );
    const startedAt = await scrolled();
    const middle = await at(page, 0.5, 0.5);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", touchPoints: object[]) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: touchPoints as { x: number; y: number }[],
      });
    await touch("touchStart", [{ x: middle.x, y: middle.y }]);
    for (let moved = 10; moved <= 120; moved += 10) {
      await touch("touchMove", [{ x: middle.x, y: middle.y - moved }]);
    }
    await touch("touchEnd", []);
    await expect.poll(scrolled).toBeGreaterThan(startedAt + 50);

    // Two fingers moving apart.
    await page.locator(".chart-canvas canvas").first().scrollIntoViewIfNeeded();
    await expect(button(page, "Reset zoom")).toHaveAttribute("aria-disabled", "true");
    const center = await at(page, 0.5, 0.4);
    const fingers = (apart: number) => [
      { x: center.x - apart, y: center.y, id: 0 },
      { x: center.x + apart, y: center.y, id: 1 },
    ];
    await touch("touchStart", fingers(20));
    for (let apart = 30; apart <= 100; apart += 10) await touch("touchMove", fingers(apart));
    await touch("touchEnd", []);
    await expect(button(page, "Reset zoom")).not.toHaveAttribute("aria-disabled", "true");
  } finally {
    await phone.close();
  }
});
