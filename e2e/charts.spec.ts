import { randomUUID } from "node:crypto";
import type { Page, TestInfo } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Bar, line, scatter, and heatmap charts drawn by ECharts at 1440 px (V-RTV-01-1). Screenshots are
// attached to the report; the assertions check the drawn pixels, so no per-platform baseline
// image is needed. Reduced motion turns the chart animation off.
test.use({
  storageState: SIGNED_IN_STATE,
  viewport: { width: 1440, height: 900 },
  reducedMotion: "reduce",
});

/** The first palette color, indigo `#4F46C8` (DESIGN.md). */
const INDIGO = [0x4f, 0x46, 0xc8] as const;

/** Indigo mixed 85% toward white `#FFFFFF`: the light end of a sequential heatmap scale. */
const INDIGO_TINT = [0xe5, 0xe3, 0xf7] as const;

/** The third palette color, orange `#B45309`: the low end of a diverging heatmap scale. */
const ORANGE = [0xb4, 0x53, 0x09] as const;

async function createChart(page: Page, type = "bar") {
  const csrf = await page.request.get("/api/auth/csrf");
  const { token } = (await csrf.json()) as { token: string };
  const workspaceId = sharedWorkspacePath().split("/").at(-1) ?? "";
  const response = await page.request.post(`/api/workspaces/${workspaceId}/charts`, {
    headers: { "x-csrf-token": token },
    data: { type, title: `Chart types ${Date.now()}` },
  });
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string } };
  return chart.id;
}

/**
 * Sends one `setField` over a second Socket.IO connection from the page (the Engine.IO v4
 * text protocol), standing in for the Configure inspector that T023 adds. Resolves with the
 * operation's ack.
 */
async function setField(page: Page, chartId: string, target: string, value: unknown) {
  const op = {
    opId: randomUUID(),
    chartId,
    scope: "chart",
    baseRevision: 0,
    kind: "setField",
    target,
    value,
  };
  return page.evaluate(
    (op) =>
      new Promise<unknown>((resolve, reject) => {
        const origin = location.origin.replace(/^http/, "ws");
        const socket = new WebSocket(`${origin}/socket.io/?EIO=4&transport=websocket`);
        const fail = (reason: string) => {
          socket.close();
          reject(new Error(reason));
        };
        const timer = setTimeout(() => fail("no ack within 10 s"), 10_000);
        socket.onmessage = (event) => {
          const packet = String(event.data);
          if (packet === "2") socket.send("3");
          else if (packet.startsWith("0")) socket.send("40");
          else if (packet.startsWith("40")) {
            socket.send(`420${JSON.stringify(["chart:join", { chartId: op.chartId }])}`);
          } else if (packet.startsWith("430")) {
            const [ack] = JSON.parse(packet.slice(3)) as [{ ok: boolean }];
            if (!ack.ok) fail(`join refused: ${packet}`);
            else socket.send(`421${JSON.stringify(["op:submit", op])}`);
          } else if (packet.startsWith("431")) {
            clearTimeout(timer);
            socket.close();
            resolve((JSON.parse(packet.slice(3)) as unknown[])[0]);
          } else if (packet.startsWith("44")) fail(`connect refused: ${packet}`);
        };
      }),
    op,
  );
}

/**
 * How many canvas pixels are close to `color`, over every canvas layer of the chart (ECharts
 * draws progressive series such as heatmaps on layers of their own).
 */
async function pixelsNear(page: Page, color: readonly [number, number, number]) {
  return page.locator(".chart-canvas canvas").evaluateAll((elements, [r, g, b]) => {
    let count = 0;
    for (const element of elements) {
      const canvas = element as HTMLCanvasElement;
      const context = canvas.getContext("2d");
      if (context === null) continue;
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < data.length; i += 4) {
        const near =
          Math.abs((data[i] ?? 0) - r) < 12 &&
          Math.abs((data[i + 1] ?? 0) - g) < 12 &&
          Math.abs((data[i + 2] ?? 0) - b) < 12;
        if (near) count += 1;
      }
    }
    return count;
  }, color);
}

/** Saves a screenshot of the editor in the test's output folder and attaches it to the report. */
async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name.replaceAll(" ", "-")}.png`);
  await page.locator(".chart-editor").screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test("draws a bar chart, then a line chart after a type switch, with no CSP errors", async ({
  page,
}, testInfo) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  const chartId = await createChart(page);
  await page.goto(`${sharedWorkspacePath()}/c/${chartId}`);
  const status = page.getByRole("banner").getByRole("status");
  await expect(status).toHaveText("Saved");

  // Bar: indigo bars, a legend, and axes named after the columns.
  await expect(page.getByRole("img", { name: "Bar chart of Visits by Month" })).toBeVisible();
  await expect.poll(() => pixelsNear(page, INDIGO)).toBeGreaterThan(2000);
  const barPixels = await pixelsNear(page, INDIGO);
  await attachScreenshot(page, testInfo, "bar chart at 1440 px");
  await expectNoAxeViolations(page);

  // Line: the same data as one indigo line with markers, which colors far fewer pixels.
  expect(await setField(page, chartId, "type", "line")).toMatchObject({ ok: true });
  await expect(page.getByRole("img", { name: "Line chart of Visits by Month" })).toBeVisible();
  await expect.poll(() => pixelsNear(page, INDIGO)).toBeGreaterThan(100);
  expect(await pixelsNear(page, INDIGO)).toBeLessThan(barPixels / 2);
  await attachScreenshot(page, testInfo, "line chart at 1440 px");
  await expectNoAxeViolations(page);

  // A chart with no x field shows the empty state instead of a drawing.
  expect(await setField(page, chartId, "encoding.x", null)).toMatchObject({ ok: true });
  await expect(page.getByRole("heading", { name: "Nothing to draw yet" })).toBeVisible();
  await expect(page.getByText("This chart needs an x field before it can be drawn.")).toBeVisible();
  await expect(page.locator(".chart-canvas")).toHaveCount(0);
  await expect(status).toHaveText("Saved");

  // The switch is stored: a reload still shows the line chart's empty state.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Nothing to draw yet" })).toBeVisible();
  const stored = await page.request.get(`/api/charts/${chartId}`);
  expect(await stored.json()).toMatchObject({
    chart: { type: "line" },
    config: { encoding: { x: null } },
  });
  expect(consoleErrors).toEqual([]);
});

test("draws a scatter plot and a heatmap with sequential and diverging scales", async ({
  page,
}, testInfo) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });

  // Scatter, created from the overview with the chart type choice: Sign-ups against Visits.
  await page.goto(sharedWorkspacePath());
  await page.getByLabel("Chart type").selectOption("scatter");
  const created = page.waitForResponse(
    (response) => response.request().method() === "POST" && response.url().endsWith("/charts"),
  );
  await page.getByRole("button", { name: "Create chart" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const { chart } = (await response.json()) as { chart: { id: string; type: string } };
  expect(chart.type).toBe("scatter");
  await expect(page.getByRole("status").filter({ hasText: "Created" })).toHaveText(
    "Created “Visits and sign-ups”.",
  );
  await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  await expect(page.getByRole("img", { name: "Scatter plot of Sign-ups by Visits" })).toBeVisible();
  await expect.poll(() => pixelsNear(page, INDIGO)).toBeGreaterThan(150);
  await attachScreenshot(page, testInfo, "scatter plot at 1440 px");
  await expectNoAxeViolations(page);

  // Heatmap: Visits by Month and Channel; the busiest cell is the full indigo.
  const heatmapId = await createChart(page, "heatmap");
  await page.goto(`${sharedWorkspacePath()}/c/${heatmapId}`);
  const sequential = "Heatmap of Visits by Month and Channel, sequential scale from 48 to 102";
  await expect(page.getByRole("img", { name: sequential })).toBeVisible();
  await expect.poll(() => pixelsNear(page, INDIGO)).toBeGreaterThan(2000);
  // The quietest cell (48) is the scale's light end, an indigo tint mixed with the surface.
  expect(await pixelsNear(page, INDIGO_TINT)).toBeGreaterThan(2000);
  expect(await pixelsNear(page, ORANGE)).toBe(0);
  await attachScreenshot(page, testInfo, "heatmap sequential at 1440 px");
  await expectNoAxeViolations(page);

  // A diverging scale centered on 80 runs from orange (48) through white to indigo (112).
  expect(await setField(page, heatmapId, "heatmap.scale", "diverging")).toMatchObject({ ok: true });
  expect(await setField(page, heatmapId, "heatmap.midpoint", 80)).toMatchObject({ ok: true });
  const diverging = "Heatmap of Visits by Month and Channel, diverging scale from 48 to 112";
  await expect(page.getByRole("img", { name: diverging })).toBeVisible();
  await expect.poll(() => pixelsNear(page, ORANGE)).toBeGreaterThan(2000);
  await attachScreenshot(page, testInfo, "heatmap diverging at 1440 px");
  expect(consoleErrors).toEqual([]);
});
