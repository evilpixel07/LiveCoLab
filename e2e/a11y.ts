import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect } from "./fixtures";

/**
 * Runs axe's WCAG 2.1 A and AA rules (color contrast included) on the current page. With
 * `contrastDecided: false` contrast may stay undecided: axe does not know that an open modal
 * dialog is above everything, so it takes one as covered by the content after it in the page.
 */
export async function expectNoAxeViolations(page: Page, { contrastDecided = true } = {}) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const violations = results.violations.map(
    (violation) =>
      `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`,
  );
  expect(violations).toEqual([]);
  // The contrast rule must have run and found text to check, not skipped the page.
  if (contrastDecided) {
    expect(results.passes.map((rule) => rule.id)).toContain("color-contrast");
  }
}

/** The focused element shows a solid outline at least 2 px wide. */
export async function expectVisibleFocusRing(target: Locator) {
  await expect(target).toBeFocused();
  const ring = await target.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };
  });
  expect(ring.style).toBe("solid");
  expect(ring.width).toBeGreaterThanOrEqual(2);
}
