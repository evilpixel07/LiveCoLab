import { randomBytes } from "node:crypto";
import type { APIRequestContext, Browser, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Sliders and drop-downs (V-EXP-03-1, V-EXP-03-2): "My view" stays in one browser and is never
// sent; "Apply for everyone" saves a shared filter that others see as a chip; the chart type,
// series, and aggregation drop-downs are shared edits, disabled for a viewer.

test.use({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
const workspaceId = () => sharedWorkspacePath().split("/").at(-1) ?? "";

async function post(request: APIRequestContext, path: string, data: object) {
  const csrf = await request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const response = await request.post(path, { headers: { "x-csrf-token": token }, data });
  expect(response.ok(), await response.text()).toBe(true);
  return response;
}

/** A new viewer of the shared workspace, invited by the shared admin account. */
async function newViewer(browser: Browser, admin: BrowserContext): Promise<StorageState> {
  const invite = await post(admin.request, `/api/workspaces/${workspaceId()}/invites`, {
    role: "viewer",
  });
  const { token } = (await invite.json()) as { token: string };
  const member = await browser.newContext();
  try {
    await post(member.request, "/api/auth/register", {
      email: `controls-${randomBytes(6).toString("hex")}@example.test`,
      displayName: "Controls viewer",
      password: randomBytes(16).toString("base64url"),
    });
    await post(member.request, `/api/invites/${token}/accept`, {});
    return await member.storageState();
  } finally {
    await member.close();
  }
}

/** Everything the page sends over its socket, except the heartbeat. */
function sentFrames(page: Page): string[] {
  const sent: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      if (!/^[23]$/.test(String(payload))) sent.push(String(payload));
    }),
  );
  return sent;
}

const filters = (page: Page) => page.getByRole("region", { name: "Filters" });
const button = (page: Page, name: string) =>
  filters(page).getByRole("button", { name, exact: true });
const toolbar = (page: Page) => page.locator(".chart-toolbar");
const everyone = (page: Page) => page.getByRole("list", { name: "Filters for everyone" });
const myView = (page: Page) => page.getByRole("list", { name: "My view filters" });
const note = (page: Page, shown: number, all = 4) =>
  expect(filters(page)).toContainText(`The chart shows ${shown} of ${all} rows.`);

/** What the arrow keys read, left to right: the chart itself is only pixels. */
async function readChart(page: Page): Promise<string[]> {
  const plot = page.getByRole("application", { name: "Chart values" });
  const spoken = plot.locator("[aria-live]");
  await plot.press("Escape");
  await plot.press("ArrowRight");
  const read = [(await spoken.textContent()) ?? ""];
  for (;;) {
    await plot.press("ArrowRight");
    const text = (await spoken.textContent()) ?? "";
    if (text === read.at(-1)) return read;
    read.push(text);
  }
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

const ALL = [
  "Month: January. Visits: 120",
  "Month: February. Visits: 145",
  "Month: March. Visits: 170",
  "Month: April. Visits: 155",
];

test("My view filters one browser; Apply for everyone shows a chip in the other", async ({
  browser,
}, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const viewer = await browser.newContext({ storageState: await newViewer(browser, admin) });
  try {
    const created = await post(admin.request, `/api/workspaces/${workspaceId()}/charts`, {
      type: "bar",
    });
    const { chart } = (await created.json()) as { chart: { id: string } };
    const url = `${sharedWorkspacePath()}/c/${chart.id}`;
    const [a, b] = [await admin.newPage(), await viewer.newPage()];
    const errors: string[] = [];
    for (const page of [a, b]) {
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
    }
    const [sentA, sentB] = [sentFrames(a), sentFrames(b)];
    for (const page of [a, b]) {
      await page.goto(url);
      await expect(page.getByRole("img", { name: /^Bar chart/ })).toBeVisible();
    }
    sentA.length = 0;
    sentB.length = 0;

    // The viewer moves the slider with the keyboard and by dragging, and picks a month.
    const from = filters(b).getByRole("slider", { name: "Visits from" });
    const to = filters(b).getByRole("slider", { name: "Visits to" });
    await from.press("ArrowRight");
    await expect(from).toHaveAttribute("aria-valuetext", "145");
    await note(b, 3);
    expect(await readChart(b)).toEqual(ALL.slice(1));
    const track = await to.boundingBox();
    if (track === null) throw new Error("no slider");
    const y = track.y + track.height / 2;
    await b.mouse.move(track.x + track.width - 10, y);
    await b.mouse.down();
    await b.mouse.move(track.x + 10 + (track.width - 20) * (2 / 3), y, { steps: 5 });
    await b.mouse.up();
    await expect(to).toHaveAttribute("aria-valuetext", "155");
    await note(b, 2);
    await expect(myView(b)).toHaveText(/Visits between 145 and 155/);
    await filters(b).getByLabel("Month value").selectOption("April");
    await note(b, 1);
    expect(await readChart(b)).toEqual(ALL.slice(3));
    await attachScreenshot(b, testInfo, "viewer my view");
    await expectNoAxeViolations(b);

    // Only there: nothing was sent, the editor's chart is whole, and a viewer cannot apply.
    expect(sentB).toEqual([]);
    expect(await readChart(a)).toEqual(ALL);
    await expect(filters(a).getByRole("list")).toHaveCount(0);
    await expect(button(b, "Apply for everyone")).toHaveCount(0);

    // The shared drop-downs are disabled for the viewer, with a view-only label.
    for (const label of ["Chart type", "Series", "Aggregation"]) {
      await expect(toolbar(b).getByLabel(label), label).toBeDisabled();
      await expect(toolbar(a).getByLabel(label), label).toBeEnabled();
    }
    await expect(toolbar(b).getByText("View only")).toBeVisible();
    await expect(toolbar(a).getByText("View only")).toHaveCount(0);

    // A reload starts over.
    await b.reload();
    await expect(b.getByRole("img", { name: /^Bar chart/ })).toBeVisible();
    await expect(filters(b).getByRole("list")).toHaveCount(0);
    expect(await readChart(b)).toEqual(ALL);

    // No matching rows: the filters stay, and clearing them brings the chart back.
    await from.press("End");
    await filters(b).getByLabel("Month value").selectOption("January");
    await expect(b.getByRole("heading", { name: "No matching rows" })).toBeVisible();
    await expect(myView(b).getByRole("listitem")).toHaveCount(2);
    await b.getByRole("button", { name: "Clear my filters" }).last().click();
    expect(await readChart(b)).toEqual(ALL);

    // The editor applies a filter for everyone: one operation, and a chip in both browsers.
    await filters(a).getByRole("slider", { name: "Visits from" }).press("ArrowRight");
    await expect(myView(a)).toHaveText(/Visits ≥ 145/);
    expect(sentA).toEqual([]);
    await button(a, "Apply for everyone").click();
    for (const page of [a, b]) {
      await expect(everyone(page)).toHaveText(/Everyone\s*Visits ≥ 145/);
      await expect(myView(page)).toHaveCount(0);
      await note(page, 3);
      expect(await readChart(page)).toEqual(ALL.slice(1));
    }
    expect(sentA.filter((frame) => frame.includes('"filters.shared"'))).toHaveLength(1);
    await expect(everyone(b).getByRole("button")).toHaveCount(0);
    await attachScreenshot(a, testInfo, "editor shared filter");
    await attachScreenshot(b, testInfo, "viewer shared filter");
    await expectNoAxeViolations(a);

    // It is saved with the chart, and the viewer's own filter narrows what it leaves.
    await b.reload();
    await expect(everyone(b)).toHaveText(/Visits ≥ 145/);
    await filters(b).getByLabel("Month value").selectOption("March");
    expect(await readChart(b)).toEqual(ALL.slice(2, 3));

    // The editor removes it for everyone; the viewer's own stays.
    await everyone(a)
      .getByRole("button", { name: /^Remove filter for everyone/ })
      .click();
    await expect(everyone(b)).toHaveCount(0);
    await note(b, 1);
    expect(await readChart(a)).toEqual(ALL);

    // The toolbar drop-downs are shared edits.
    await toolbar(a).getByLabel("Series").selectOption({ label: "Month" });
    await toolbar(a).getByLabel("Aggregation").selectOption("sum");
    await toolbar(a).getByLabel("Chart type").selectOption("line");
    await expect(toolbar(b).getByLabel("Series").locator("option:checked")).toHaveText("Month");
    await expect(toolbar(b).getByLabel("Aggregation")).toHaveValue("sum");
    await expect(toolbar(b).getByLabel("Chart type")).toHaveValue("line");
    await expect(b.getByRole("img", { name: /^Line chart/ })).toBeVisible();
    for (const frame of ["encoding.series", "encoding.aggregate", '"type"']) {
      expect(
        sentA.some((sent) => sent.includes("setField") && sent.includes(frame)),
        frame,
      ).toBe(true);
    }
    await toolbar(a).getByLabel("Chart type").selectOption("scatter");
    await expect(toolbar(a).getByLabel("Aggregation")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await Promise.all([admin.close(), viewer.close()]);
  }
});

test("the filters fit a phone and work by touch", async ({ browser }, testInfo) => {
  const phone = await browser.newContext({
    storageState: SIGNED_IN_STATE,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  try {
    const created = await post(phone.request, `/api/workspaces/${workspaceId()}/charts`, {
      type: "bar",
    });
    const { chart } = (await created.json()) as { chart: { id: string } };
    const page = await phone.newPage();
    await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
    const from = filters(page).getByRole("slider", { name: "Visits from" });
    await from.scrollIntoViewIfNeeded();
    const box = await from.boundingBox();
    if (box === null) throw new Error("no slider");
    expect(box.height).toBeGreaterThanOrEqual(43.9);

    // A finger on the left thumb, moved a third of the way.
    const cdp = await phone.newCDPSession(page);
    const y = box.y + box.height / 2;
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", x?: number) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: x === undefined ? [] : [{ x, y }],
      });
    await touch("touchStart", box.x + 22);
    for (let step = 1; step <= 5; step += 1) {
      await touch("touchMove", box.x + 22 + ((box.width - 44) / 3) * (step / 5));
    }
    await touch("touchEnd");
    await expect(from).toHaveAttribute("aria-valuetext", "145");
    await note(page, 3);

    for (const control of await filters(page).locator("button, select").all()) {
      const size = await control.boundingBox();
      expect(size?.height ?? 0).toBeGreaterThanOrEqual(43.9);
    }
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await attachScreenshot(page, testInfo, "phone filters");
    await expectNoAxeViolations(page);
  } finally {
    await phone.close();
  }
});
