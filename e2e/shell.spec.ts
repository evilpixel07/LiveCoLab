import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const workspace = "/w/demo";

/** Runs axe's WCAG 2.1 A and AA rules (color contrast included) on the current page. */
async function expectNoAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const violations = results.violations.map(
    (violation) =>
      `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`,
  );
  expect(violations).toEqual([]);
  // The contrast rule must have run and found text to check, not skipped the page.
  expect(results.passes.map((rule) => rule.id)).toContain("color-contrast");
}

/** The focused element shows a solid outline at least 2 px wide. */
async function expectVisibleFocusRing(target: Locator) {
  await expect(target).toBeFocused();
  const ring = await target.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
  expect(ring.style).toBe("solid");
  expect(ring.width).toBeGreaterThanOrEqual(2);
}

async function expectTouchTargets(scope: Locator) {
  const controls = scope.locator("a:visible, button:visible");
  const count = await controls.count();
  expect(count).toBeGreaterThan(0);
  for (let index = 0; index < count; index += 1) {
    const box = await controls.nth(index).boundingBox();
    expect(box, `control ${index}`).not.toBeNull();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
  }
}

test.describe("app shell at 1440 px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("shows the rail and the inspector tabs inline", async ({ page }) => {
    await page.goto(workspace);
    await expect(page.getByRole("button", { name: "Open navigation" })).toHaveCount(0);
    // Inter comes from the app's own origin.
    expect(
      await page.evaluate(async () => {
        await document.fonts.ready;
        let loaded = false;
        document.fonts.forEach((face) => {
          if (face.family.includes("Inter Variable") && face.status === "loaded") loaded = true;
        });
        return loaded;
      }),
    ).toBe(true);

    const rail = page.getByRole("navigation", { name: "Workspace" });
    await expect(rail.getByRole("link")).toHaveText(["Charts", "Datasets", "Settings"]);
    await expect(rail.getByRole("link", { name: "Charts" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await rail.getByRole("link", { name: "Datasets" }).click();
    await expect(page).toHaveURL(/\/w\/demo\/datasets$/);
    await expect(page.getByRole("heading", { level: 1, name: "Datasets" })).toBeVisible();
    await expect(rail.getByRole("link", { name: "Datasets" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const inspector = page.getByRole("complementary", { name: "Inspector" });
    await expect(inspector.getByRole("tab")).toHaveText(["Configure", "Comments", "History"]);
    await expect(inspector.getByRole("tab", { name: "Configure" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await inspector.getByRole("tab", { name: "Comments" }).click();
    await expect(inspector.getByRole("tabpanel")).toContainText("No comments yet");
    await page.keyboard.press("ArrowRight");
    const history = inspector.getByRole("tab", { name: "History" });
    await expect(history).toHaveAttribute("aria-selected", "true");
    await expect(inspector.getByRole("tabpanel")).toContainText("No versions yet");

    await expectNoAxeViolations(page);
  });

  test("shows a visible focus ring for keyboard focus", async ({ page }) => {
    await page.goto(workspace);
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByRole("link", { name: "Charts" }));
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByRole("link", { name: "Datasets" }));
  });
});

test.describe("app shell at 360 px", () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true });

  test("collapses the rail into a drawer", async ({ page }) => {
    await page.goto(workspace);
    await expect(page.getByRole("navigation", { name: "Workspace" })).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await expectTouchTargets(page.locator("body"));

    const menu = page.getByRole("button", { name: "Open navigation" });
    await menu.click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer.getByRole("link")).toHaveText(["Charts", "Datasets", "Settings"]);
    await expectTouchTargets(drawer);
    await expectNoAxeViolations(page);

    await drawer.getByRole("link", { name: "Settings" }).click();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(/\/w\/demo\/settings$/);
    await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    await expect(menu).toBeFocused();

    await menu.click();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(menu).toBeFocused();
  });

  test("opens inspector sections as sheets", async ({ page }) => {
    await page.goto(workspace);
    await expect(page.getByRole("complementary", { name: "Inspector" })).toHaveCount(0);

    const launcher = page.getByRole("button", { name: "History" });
    await launcher.click();
    const sheet = page.getByRole("dialog", { name: "Inspector" });
    await expect(sheet.getByRole("tab")).toHaveText(["Configure", "Comments", "History"]);
    await expect(sheet.getByRole("tab", { name: "History" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(sheet.getByRole("tabpanel")).toContainText("No versions yet");
    await sheet.getByRole("tab", { name: "Comments" }).click();
    await expect(sheet.getByRole("tabpanel")).toContainText("No comments yet");
    await expectTouchTargets(sheet);
    await expectNoAxeViolations(page);

    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(sheet).toBeHidden();
    await expect(launcher).toBeFocused();
  });

  test("shows a visible focus ring for keyboard focus", async ({ page }) => {
    await page.goto(workspace);
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByRole("button", { name: "Open navigation" }));
  });

  test("turns off sheet animation when reduced motion is preferred", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(workspace);
    await page.getByRole("button", { name: "Open navigation" }).click();
    const duration = await page
      .getByRole("dialog", { name: "Navigation" })
      .evaluate((element) => parseFloat(getComputedStyle(element).animationDuration));
    expect(duration).toBeLessThan(0.001);
  });
});
