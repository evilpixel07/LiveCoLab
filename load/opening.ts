import { SESSION_COOKIE } from "@livecolab/server/src/auth/session.js";
import { chromium } from "@playwright/test";
import type { LoadClient, LoadData } from "./data.js";
import { summarize, type Summary } from "./stats.js";

/**
 * Opens the chart with the large dataset `times` times, each in a new browser profile without a
 * cache, and measures from the start of the navigation until the chart is drawn, in ms.
 */
export async function timeOpening(
  origin: string,
  { workspaceId, large }: LoadData,
  client: LoadClient,
  times: number,
): Promise<Summary> {
  const browser = await chromium.launch();
  try {
    const samples: number[] = [];
    // One more, uncounted, starts the browser and the server's own caches.
    for (let count = 0; count <= times; count += 1) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.addCookies([{ name: SESSION_COOKIE, value: client.token, url: origin }]);
      const page = await context.newPage();
      await page.goto(`${origin}/w/${workspaceId}/c/${large.chartId}`, { waitUntil: "commit" });
      const drawn = await page.waitForFunction(
        () => performance.getEntriesByName("chart-drawn")[0]?.startTime,
        undefined,
        { timeout: 60_000 },
      );
      const ms = await drawn.jsonValue();
      if (count > 0 && ms !== undefined) samples.push(ms);
      await context.close();
    }
    return summarize(samples);
  } finally {
    await browser.close();
  }
}
