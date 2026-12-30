import type { Locator, Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { expect, test } from "./fixtures";

test.use({ viewport: { width: 1440, height: 900 } });

const bar = (area: Locator, index: number) => area.locator(".plot-column").nth(index);
const value = (area: Locator, index: number) => bar(area, index).locator(".plot-value");

/** Opens the page at a chapter, without waiting for smooth scrolling. */
async function open(page: Page, chapter: string): Promise<Locator> {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("body")).toHaveClass(/landing-ready/);
  await page.evaluate((id) => {
    document.documentElement.style.scrollBehavior = "auto";
    document.getElementById(id)?.scrollIntoView();
  }, chapter);
  expect(errors).toEqual([]);
  return page.locator(`#${chapter}`);
}

async function middle(target: Locator): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (box === null) throw new Error("not on the page");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** A height on a chart, as a value of its scale. */
async function heightOf(area: Locator, visits: number): Promise<number> {
  const box = await area.locator(".plot-layer").boundingBox();
  if (box === null) throw new Error("no chart");
  return box.y + box.height * (1 - visits / 200);
}

test("the file dropped on the chart becomes bars, which follow its numbers", async ({ page }) => {
  const chapter = await open(page, "import");
  await expect(value(chapter, 0)).toBeHidden();

  // Let go outside the chart: nothing is imported.
  const file = await middle(chapter.locator(".try-file"));
  const chart = await middle(chapter.locator(".try-window"));
  await page.mouse.move(file.x, file.y);
  await page.mouse.down();
  await page.mouse.move(file.x + 40, file.y + 40, { steps: 3 });
  await page.mouse.up();
  await expect(chapter).toHaveAttribute("data-state", "waiting");

  await page.mouse.move(file.x, file.y);
  await page.mouse.down();
  await page.mouse.move(chart.x, chart.y, { steps: 5 });
  await expect(chapter.locator(".try-window")).toHaveAttribute("data-over");
  await page.mouse.up();
  await expect(chapter).toHaveAttribute("data-state", "done");
  await expect(page.locator(".try-chip")).toHaveCount(0);
  await expect(value(chapter, 0)).toBeVisible();

  const march = chapter.getByRole("spinbutton", { name: "March visits" });
  await march.fill("64");
  await expect(value(chapter, 2)).toHaveText("64");
  await expect(bar(chapter, 2)).toHaveAttribute("data-owner", "you");
  await march.fill("900");
  await march.press("Tab");
  await expect(march).toHaveValue("200");
  await march.fill("");
  await march.press("Tab");
  await expect(march).toHaveValue("200");
  await expectNoAxeViolations(page);
  // The next chapters work on the same data.
  await expect(value(page.locator(".try-hers"), 2)).toHaveText("200");

  await chapter.getByRole("button", { name: "Start over" }).click();
  await expect(chapter.getByRole("button", { name: "Import sample-visits.csv" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(march).toHaveValue("170");
});

test("a bar dragged in one window moves in the other, both ways", async ({ page }) => {
  const chapter = await open(page, "collaborate");
  const yours = chapter.locator(".try-yours");
  const hers = chapter.locator(".try-hers");

  // Mira's own change arrives in the visitor's window.
  await expect(yours.locator(".try-last")).toHaveText(/^Mira set \w+ to \d+$/, { timeout: 10_000 });
  await expect(yours.locator('.live-cursor[data-owner="mira"]')).toBeVisible();
  await chapter.getByRole("button", { name: "Pause Mira" }).click();
  await page.waitForTimeout(800);

  const { x } = await middle(bar(yours, 0));
  // Above every bar: a bar held by its grip keeps its distance from the pointer.
  await page.mouse.move(x, await heightOf(yours, 198));
  await page.mouse.down();
  await page.mouse.move(x, await heightOf(yours, 60), { steps: 6 });
  await page.mouse.up();
  await expect(value(yours, 0)).toHaveText(/^(59|60|61)$/);
  const set = await value(yours, 0).textContent();
  await expect(value(hers, 0)).toHaveText(set ?? "");
  await expect(hers.locator(".try-last")).toHaveText(`You set January to ${set}`);
  await expect(hers.locator('.live-cursor[data-owner="you"]')).toBeVisible();

  // By keyboard
  const april = yours.getByRole("slider", { name: "April visits" });
  await april.focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("PageUp");
  await page.keyboard.press("ArrowUp");
  await expect(april).toHaveAttribute("aria-valuenow", "30");
  await expect(value(hers, 3)).toHaveText("30");

  // Paused, Mira leaves everything as it is.
  const before = await hers.locator(".plot-value").allTextContents();
  await page.waitForTimeout(3500);
  expect(await hers.locator(".plot-value").allTextContents()).toEqual(before);
});

test("a comment is pinned to the bar it is about, and Dev answers", async ({ page }) => {
  const chapter = await open(page, "annotate");
  const input = chapter.getByRole("textbox");
  const comments = chapter.getByRole("listitem");
  await expect(comments).toHaveText([/Mira on March\s*March had the most visits\./]);

  await chapter.getByRole("button", { name: "120 visits in Jan" }).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveAccessibleName("Comment on January");
  // Nothing to post
  await page.keyboard.press("Enter");
  await expect(comments).toHaveCount(1);
  await input.fill("<b>Slow start?</b>");
  await page.keyboard.press("Enter");
  await expect(comments).toHaveCount(2);
  await expect(comments.nth(1)).toContainText("You on January");
  await expect(comments.nth(1)).toContainText("<b>Slow start?</b>");
  await expect(comments.nth(1)).toContainText("Seen it. January is 50 behind March.");
  const pin = await middle(chapter.locator(".plot-pin-you"));
  expect(Math.abs(pin.x - (await middle(bar(chapter, 0))).x)).toBeLessThan(4);

  // By keyboard, on the bar that has Mira's comment: both pins can be seen.
  await chapter.getByRole("button", { name: "170 visits in Mar" }).press("Enter");
  await page.keyboard.type("Why March?");
  await page.keyboard.press("Enter");
  await expect(comments.nth(2)).toContainText("Nothing beats March at 170.");
  const [mira, you] = [
    await chapter.locator(".plot-pin:not(.plot-pin-you)").boundingBox(),
    await chapter.locator(".plot-pin-you").nth(1).boundingBox(),
  ];
  expect((mira?.x ?? 0) + (mira?.width ?? 0)).toBeLessThanOrEqual(you?.x ?? 0);
  await expectNoAxeViolations(page);
});

test("with less motion everything can be tried, and nothing moves by itself", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const chapter = await open(page, "import");
  await chapter.getByRole("button", { name: "Import sample-visits.csv" }).click();
  await expect(chapter).toHaveAttribute("data-state", "done");
  await page.locator("#collaborate").evaluate((node) => {
    node.scrollIntoView();
  });
  await page.waitForTimeout(3500);
  await expect(page.locator(".try-hers .plot-value")).toHaveText(["120", "145", "170", "155"]);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });

  test("both windows fit on the screen, and only the grip takes hold of a bar", async ({
    page,
  }) => {
    const chapter = await open(page, "collaborate");
    await chapter.getByRole("button", { name: "Pause Mira" }).tap();
    await chapter.locator(".try-windows").evaluate((node) => {
      node.scrollIntoView({ block: "end" });
    });
    await expect(chapter.locator(".try-yours .plot")).toBeInViewport({ ratio: 1 });
    await expect(chapter.locator(".try-hers")).toBeInViewport({ ratio: 1 });
    const january = bar(chapter.locator(".try-yours"), 0);
    const before = await value(chapter.locator(".try-yours"), 0).textContent();
    const { x, y } = await middle(january);
    await page.touchscreen.tap(x, y + 40);
    await expect(value(chapter.locator(".try-yours"), 0)).toHaveText(before ?? "");
    const grip = await january.locator(".plot-grip").boundingBox();
    expect(grip?.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.locator("#import").getByRole("button", { name: "Import" }).tap();
    await expect(page.locator("#import")).toHaveAttribute("data-state", "done");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await expectNoAxeViolations(page);
  });
});
