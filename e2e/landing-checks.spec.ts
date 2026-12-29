import type { Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { expect, test } from "./fixtures";

const SECTIONS = ["hero", "import", "collaborate", "annotate", "closing"] as const;

async function openScene(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator(".scene-stage")).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
}

/** Two drawn frames, after which the scene has answered the last scroll. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))),
  );

/** Drawn pixels for each CSS pixel of the scene. */
const pixelRatio = (page: Page) =>
  page.locator(".scene-stage canvas").evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    return canvas.width / canvas.clientWidth;
  });

for (const { width, height } of [
  { width: 360, height: 740 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
]) {
  test(`stays light, readable, and accessible through the story at ${width} px`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height });
    await openScene(page);
    for (const [index, name] of SECTIONS.entries()) {
      const section = page.locator("main > section").nth(index);
      await section.evaluate((node) => {
        node.scrollIntoView();
      });
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath(`${width}-${index}-${name}.png`) });
      // On a phone the picture is below the copy, so its settled frame is another view.
      if (width < 900) {
        await section.locator(".landing-scene").evaluate((node) => {
          node.scrollIntoView({ block: "center" });
        });
        await settle(page);
        await page.screenshot({ path: testInfo.outputPath(`${width}-${index}-${name}-scene.png`) });
      }
    }
    await page.locator("#collaborate").evaluate((node) => {
      node.scrollIntoView();
    });
    await settle(page);
    await expectNoAxeViolations(page);

    // In small steps down the whole page: the scene never lies over the copy.
    const covered = await page.evaluate(async () => {
      const found: string[] = [];
      const frame = () => new Promise((done) => requestAnimationFrame(done));
      const end = document.documentElement.scrollHeight - window.innerHeight;
      for (let y = 0; y <= end; y += 160) {
        window.scrollTo(0, y);
        await frame();
        await frame();
        const scene = document.querySelector(".scene-stage")?.getBoundingClientRect();
        if (scene === undefined) return ["the scene is gone"];
        for (const copy of document.querySelectorAll(".landing-copy")) {
          const box = copy.getBoundingClientRect();
          const apart =
            box.right <= scene.left ||
            box.left >= scene.right ||
            box.bottom <= scene.top ||
            box.top >= scene.bottom;
          if (!apart) found.push(`${copy.textContent?.slice(0, 30)} at ${y}`);
        }
      }
      return found;
    });
    expect(covered).toEqual([]);

    // Every color of every large surface, gradients included.
    const darkest = await page.evaluate(() => {
      const surfaces = document.querySelectorAll(
        "body, .landing-header, main, main > section, .landing-footer, .landing-scene",
      );
      const levels = [...surfaces].flatMap((node) => {
        const { backgroundColor, backgroundImage } = getComputedStyle(node);
        return [...`${backgroundColor} ${backgroundImage}`.matchAll(/rgba?\(([^)]+)\)/g)]
          .map((match) => (match[1] ?? "").split(",").map(Number))
          .filter(([, , , alpha = 1]) => alpha > 0)
          .map(([red = 0, green = 0, blue = 0]) => Math.min(red, green, blue));
      });
      return { count: levels.length, level: Math.min(...levels) };
    });
    expect(darkest.count).toBeGreaterThan(5);
    expect(darkest.level).toBeGreaterThanOrEqual(230);
  });
}

test.describe("pixel ratio", () => {
  test.describe("on a sharp desktop screen", () => {
    test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

    test("is capped at 1.5", async ({ page }) => {
      await openScene(page);
      expect(await pixelRatio(page)).toBeCloseTo(1.5, 1);
    });
  });

  test.describe("on a phone", () => {
    test.use({
      viewport: { width: 360, height: 740 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });

    test("is 1, also on its side", async ({ page }) => {
      await openScene(page);
      expect(await pixelRatio(page)).toBeCloseTo(1, 1);
      await page.setViewportSize({ width: 915, height: 412 });
      await settle(page);
      expect(await pixelRatio(page)).toBeCloseTo(1, 1);
    });

    test("fits the whole chart below the header, upright and on its side", async ({
      page,
    }, testInfo) => {
      await openScene(page);
      for (const viewport of [
        { width: 360, height: 740 },
        { width: 740, height: 360 },
      ]) {
        await page.setViewportSize(viewport);
        const frame = page.locator("#annotate .landing-scene");
        await frame.evaluate((node) => {
          node.scrollIntoView({ block: "center" });
        });
        await settle(page);
        // The story is settled: the pin has landed and has its number.
        await expect(frame.locator(".scene-pin")).toBeVisible();
        const box = await frame.boundingBox();
        expect(box?.y).toBeGreaterThanOrEqual(64);
        expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(viewport.height);
        await page.locator("#collaborate .landing-scene").evaluate((node) => {
          node.scrollIntoView({ block: "center" });
        });
        await settle(page);
        const place = async (selector: string) =>
          page.locator(selector).evaluate((node) => node.getBoundingClientRect().toJSON());
        const [stage, tooltip] = [await place(".scene-stage"), await place(".scene-tooltip")];
        expect(tooltip.top).toBeGreaterThanOrEqual(stage.top);
        await page.screenshot({ path: testInfo.outputPath(`phone-${viewport.width}.png`) });
      }
    });
  });
});
