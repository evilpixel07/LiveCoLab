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

/** A new member of the shared workspace with `role`, invited by the shared admin account. */
async function newMember(
  browser: Browser,
  admin: BrowserContext,
  role: "viewer" | "editor",
): Promise<StorageState> {
  const invite = await post(admin.request, `/api/workspaces/${workspaceId()}/invites`, {
    role,
  });
  const { token } = (await invite.json()) as { token: string };
  const member = await browser.newContext();
  try {
    await post(member.request, "/api/auth/register", {
      email: `controls-${randomBytes(6).toString("hex")}@example.test`,
      displayName: `Controls ${role}`,
      password: randomBytes(16).toString("base64url"),
    });
    await post(member.request, `/api/invites/${token}/accept`, {});
    return await member.storageState();
  } finally {
    await member.close();
  }
}

/** Imports the CSV as a new dataset and creates a bar chart on it; returns the chart's path. */
async function csvChart(request: APIRequestContext, csv: string): Promise<string> {
  const { token } = (await (await request.get("/api/auth/csrf")).json()) as { token: string };
  const upload = await request.post(`/api/workspaces/${workspaceId()}/datasets/uploads`, {
    headers: { "x-csrf-token": token },
    multipart: {
      file: { name: "controls.csv", mimeType: "text/csv", buffer: Buffer.from(csv) },
    },
  });
  expect(upload.status()).toBe(201);
  const { upload: preview } = (await upload.json()) as {
    upload: { id: string; columns: { type: string }[] };
  };
  const confirmed = await post(request, `/api/uploads/${preview.id}/confirm`, {
    columns: preview.columns.map(({ type }) => ({ type })),
  });
  const { dataset } = (await confirmed.json()) as { dataset: { id: string } };
  const created = await post(request, `/api/workspaces/${workspaceId()}/charts`, {
    type: "bar",
    datasetId: dataset.id,
  });
  const { chart } = (await created.json()) as { chart: { id: string } };
  return `${sharedWorkspacePath()}/c/${chart.id}`;
}

/** Opens a chart on imported data and chooses its fields, which such a chart starts without. */
async function openWithFields(page: Page, url: string, x: string, y: string) {
  await page.goto(url);
  const inspector = page.getByRole("region", { name: "Data", exact: true });
  await inspector.getByLabel("X field").selectOption({ label: x });
  await inspector.getByRole("checkbox", { name: y, exact: true }).check();
  await expect(page.getByRole("img", { name: /^Bar chart/ })).toBeVisible();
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

/** Chooses a value in a searchable drop-down by typing it. */
async function pickValue(page: Page, label: string, value: string) {
  const field = filters(page).getByRole("combobox", { name: label });
  await field.click();
  await field.fill(value);
  await page
    .getByRole("listbox", { name: label })
    .getByRole("option", { name: value, exact: true })
    .click();
  await expect(field).toHaveValue(value);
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
  const viewer = await browser.newContext({
    storageState: await newMember(browser, admin, "viewer"),
  });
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
    await pickValue(b, "Month value", "April");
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
    await pickValue(b, "Month value", "January");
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
    await pickValue(b, "Month value", "March");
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

    for (const control of await filters(page).locator("button, select, input[type=text]").all()) {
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

test("two editors applying filters at the same time never overwrite each other", async ({
  browser,
}, testInfo) => {
  const admin = await browser.newContext({ storageState: SIGNED_IN_STATE });
  const other = await browser.newContext({
    storageState: await newMember(browser, admin, "editor"),
  });
  try {
    const created = await post(admin.request, `/api/workspaces/${workspaceId()}/charts`, {
      type: "bar",
    });
    const { chart } = (await created.json()) as { chart: { id: string } };
    const [a, b] = [await admin.newPage(), await other.newPage()];
    // Holds what the server sends to A, so that A applies without having seen B's change.
    let holding = false;
    const held: (() => void)[] = [];
    await a.routeWebSocket(/socket\.io/, (socket) => {
      const server = socket.connectToServer();
      server.onMessage((message) => {
        if (holding) held.push(() => socket.send(message));
        else socket.send(message);
      });
    });
    const release = () => {
      holding = false;
      for (const send of held.splice(0)) send();
    };
    for (const page of [a, b]) {
      await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
      await expect(page.getByRole("img", { name: /^Bar chart/ })).toBeVisible();
    }

    // Both choose their own filter, with no shared ones on screen.
    await filters(a).getByRole("slider", { name: "Visits from" }).press("ArrowRight");
    await pickValue(a, "Month value", "April");
    await filters(b).getByRole("slider", { name: "Visits to" }).press("ArrowLeft");
    holding = true;
    await button(b, "Apply for everyone").click();
    await expect(everyone(b)).toHaveText(/Visits ≤ 155/);
    await button(a, "Apply for everyone").click();

    // Until A's save is answered, A's filters stay and nothing can be applied again.
    await expect(button(a, "Saving for everyone…")).toHaveAttribute("aria-disabled", "true");
    await expect(myView(a).getByRole("listitem")).toHaveCount(2);
    await expect(everyone(a)).toHaveCount(0);

    // Refused: A sees B's filter and why, and still has both of their own to review.
    release();
    await expect(filters(a).getByRole("alert")).toContainText("yours were not applied");
    await expect(everyone(a)).toHaveText(/Visits ≤ 155/);
    await expect(myView(a).getByRole("listitem")).toHaveText([/Visits ≥ 145/, /Month is “April”/]);
    await expect(everyone(b).getByRole("listitem")).toHaveCount(1);
    await attachScreenshot(a, testInfo, "conflict");
    await expectNoAxeViolations(a);

    // After the review, A applies again, and everyone has both editors' filters.
    await button(a, "Apply for everyone").click();
    for (const page of [a, b]) {
      await expect(everyone(page).getByRole("listitem")).toHaveText([
        /Visits ≤ 155/,
        /Visits ≥ 145/,
        /Month is “April”/,
      ]);
      expect(await readChart(page)).toEqual(ALL.slice(3));
    }
    await expect(myView(a)).toHaveCount(0);
    await expect(filters(a).getByRole("alert")).toHaveCount(0);

    // Removing one is checked the same way.
    holding = true;
    await everyone(b)
      .getByRole("button", { name: /Month is/ })
      .click();
    await expect(everyone(b).getByRole("listitem")).toHaveCount(2);
    await everyone(a)
      .getByRole("button", { name: /Visits ≥ 145/ })
      .click();
    release();
    await expect(filters(a).getByRole("alert")).toContainText("nothing was removed");
    await expect(everyone(a).getByRole("listitem")).toHaveText([/Visits ≤ 155/, /Visits ≥ 145/]);
    await expect(everyone(b).getByRole("listitem")).toHaveCount(2);
  } finally {
    await Promise.all([admin.close(), other.close()]);
  }
});

test("any value can be found and chosen, also outside the first 200", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const csv = ["City,Visits"];
    for (let index = 1; index <= 450; index += 1) {
      csv.push(`City ${String(index).padStart(3, "0")},${index}`);
    }
    const url = await csvChart(context.request, csv.join("\n"));
    const page = await context.newPage();
    await openWithFields(page, url, "City", "Visits");

    // 200 at once; City 399 is not among them, and the search finds it.
    const field = filters(page).getByRole("combobox", { name: "City value" });
    const options = page.getByRole("listbox", { name: "City value" }).getByRole("option");
    await field.click();
    await expect(options).toHaveCount(201); // "All values" and 200 of them.
    await expect(options.filter({ hasText: "City 399" })).toHaveCount(0);
    await expect(filters(page)).toContainText("200 of 450 values shown. Type to find any of them.");
    await page.keyboard.type("399");
    await expect(options).toHaveText(["City 399"]);
    await attachScreenshot(page, testInfo, "value search");
    await page.keyboard.press("Enter");
    await expect(field).toHaveValue("City 399");
    await note(page, 1, 450);
    expect(await readChart(page)).toEqual(["City: City 399. Visits: 399"]);

    // The selected value stays first in the list, whatever is searched; Escape changes nothing.
    await field.click();
    await expect(options).toHaveCount(201);
    await expect(options.nth(1)).toHaveText("City 399");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await field.fill("City 00");
    await expect(options.first()).toHaveText("City 399");
    await expect(options).toHaveCount(10);
    await attachScreenshot(page, testInfo, "value selected");
    await field.fill("nowhere");
    await expect(filters(page)).toContainText("No values match.");
    await field.press("Escape");
    await expect(options).toHaveCount(0);
    await expect(field).toHaveValue("City 399");
    await field.press("ArrowDown");
    await field.press("ArrowUp");
    await field.press("Enter");
    await expect(field).toHaveValue("All values");
    await expect(myView(page)).toHaveCount(0);

    // On a phone the list stays inside the page.
    await page.setViewportSize({ width: 390, height: 844 });
    await field.click();
    await field.fill("City 44");
    await page.getByRole("option", { name: "City 445" }).scrollIntoViewIfNeeded();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await attachScreenshot(page, testInfo, "value search phone");
    // Scrolled under the header, neither the slider nor the open list covers it.
    const covering = await page.evaluate(() => {
      const header = document.querySelector("header")?.getBoundingClientRect();
      if (header === undefined) return ["no header"];
      return [".range-thumb-top", ".range-slider input", ".value-picker-popup"].filter((part) => {
        const element = document.querySelector(part);
        if (element === null) return part !== ".range-thumb-top";
        const middle = header.top + header.height / 2;
        window.scrollBy(0, element.getBoundingClientRect().top - middle + 10);
        const { left, right } = element.getBoundingClientRect();
        return [left + 10, (left + right) / 2, right - 10].some(
          (x) => document.elementFromPoint(x, middle)?.closest("header") === null,
        );
      });
    });
    expect(covering).toEqual([]);
    await page.getByRole("option", { name: "City 445" }).click();
    await expect(field).toHaveValue("City 445");
  } finally {
    await context.close();
  }
});

test("more than 20 filters for everyone are refused with the reason, and can be revised", async ({
  browser,
}, testInfo) => {
  test.slow();
  const context = await browser.newContext({ storageState: SIGNED_IN_STATE });
  try {
    const names = Array.from({ length: 21 }, (_, index) => `Tag ${index + 1}`);
    const row = (tag: string, visits: number) => [...names.map(() => tag), visits].join(",");
    const csv = [[...names, "Visits"].join(","), row("red", 1), row("blue", 2)].join("\n");
    const url = await csvChart(context.request, csv);
    const page = await context.newPage();
    await openWithFields(page, url, "Tag 1", "Visits");
    for (const name of names) {
      await filters(page).getByLabel("Filter by").selectOption(name);
      await pickValue(page, `${name} value`, "red");
    }

    await filters(page).getByRole("combobox", { name: "Tag 21 value" }).click();
    await expect(page.getByRole("listbox", { name: "Tag 21 value" })).toBeVisible();
    await expectNoAxeViolations(page);
    await page.keyboard.press("Escape");

    await button(page, "Apply for everyone").click();
    await expect(filters(page).getByRole("alert")).toContainText(
      "at most 20 filters for everyone, and this would make 21. Nothing was applied. Remove at least 1 ",
    );
    await expect(myView(page).getByRole("listitem")).toHaveCount(21);
    await expect(everyone(page)).toHaveCount(0);
    await attachScreenshot(page, testInfo, "filter limit");

    await myView(page).getByRole("button").last().click();
    await expect(filters(page).getByRole("alert")).toHaveCount(0);
    await button(page, "Apply for everyone").click();
    await expect(everyone(page).getByRole("listitem")).toHaveCount(20);
    await expect(myView(page)).toHaveCount(0);
  } finally {
    await context.close();
  }
});
