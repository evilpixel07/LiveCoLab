import type { Page } from "@playwright/test";
import { expectNoAxeViolations, expectVisibleFocusRing } from "./a11y";
import { SIGNED_IN_STATE } from "./auth-state";
import { expect, test } from "./fixtures";

const HEADINGS = [
  "Build charts together, in real time.",
  "Turn a dataset into a chart.",
  "See changes as they happen.",
  "Keep the discussion on the chart.",
  "Start your first workspace.",
];

/** The scripts and stylesheets a page load asks for. */
function trackAssets(page: Page): string[] {
  const paths: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/\.(js|css)$/.test(pathname)) paths.push(pathname);
  });
  return paths;
}

test("reads and leads onward with every script blocked", async ({ page }) => {
  let blocked = 0;
  await page.route("**/*.js", (route) => {
    blocked += 1;
    return route.abort();
  });
  await page.goto("/");
  expect(blocked).toBeGreaterThan(0);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(HEADINGS[0] ?? "");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(HEADINGS.slice(1));
  const table = page.getByRole("table", { name: "Sample data" });
  await expect(table.getByRole("row")).toHaveText([
    "MonthVisits",
    "January120",
    "February145",
    "March170",
    "April155",
  ]);
  await expect(page.getByText("sample-visits.csv")).toBeVisible();
  await expect(page.getByText("Collaboration demo")).toBeVisible();
  await expect(page.getByText("March had the most visits.")).toBeVisible();
  await expect(page.locator("svg.poster")).toHaveCount(5);

  const header = page.getByRole("banner");
  const hero = page.getByRole("region", { name: HEADINGS[0] ?? "" });
  for (const link of [
    header.getByRole("link", { name: "How it works" }),
    hero.getByRole("link", { name: "See how it works" }),
  ]) {
    await page.goto("/");
    await link.click();
    await expect(page).toHaveURL(/\/#import$/);
    await expect(page.getByRole("heading", { name: HEADINGS[1] ?? "" })).toBeInViewport();
  }

  const closing = page.getByRole("region", { name: HEADINGS[4] ?? "" });
  for (const area of [header, hero, closing]) {
    await page.goto("/");
    await area.getByRole("link", { name: "Create a workspace" }).click();
    await expect(page).toHaveURL(/\/register$/);
  }
  for (const area of [header, closing]) {
    await page.goto("/");
    await area.getByRole("link", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/signin$/);
  }
});

test("shares no page bundle with the app", async ({ page }) => {
  const assets = trackAssets(page);
  await page.goto("/", { waitUntil: "networkidle" });
  const landing = assets.splice(0).filter((path) => /landing|scene/.test(path));
  expect(landing.some((path) => path.endsWith(".js"))).toBe(true);
  expect(landing.some((path) => path.endsWith(".css"))).toBe(true);
  // three.js, which only this page loads.
  expect(landing.some((path) => path.includes("scene"))).toBe(true);

  // The app's screens, a share link's page, and an embed's.
  for (const path of ["/signin", "/register", "/w", "/s/none", "/embed/none"]) {
    await page.goto(path, { waitUntil: "networkidle" });
    const loaded = assets.splice(0);
    expect(loaded.length, path).toBeGreaterThan(0);
    expect(
      loaded.filter((asset) => landing.includes(asset)),
      path,
    ).toEqual([]);
  }

  // The app leads back to the landing page, which is another document.
  await page.goto("/signin");
  await page.getByRole("link", { name: "LiveCoLab" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(HEADINGS[0] ?? "");
});

test("works by keyboard, on every width, without axe violations", async ({ page }) => {
  for (const width of [360, 768, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/", { waitUntil: "networkidle" });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, `${width} px`).toBe(0);
    for (const link of await page.locator("a:visible:not(.landing-skip)").all()) {
      const box = await link.boundingBox();
      expect(box?.height, `${width} px: ${await link.textContent()}`).toBeGreaterThanOrEqual(44);
    }
    await expect(page.getByRole("banner").getByRole("link", { name: "How it works" })).toBeVisible({
      visible: width >= 640,
    });
    await expectNoAxeViolations(page);
  }

  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  await expectVisibleFocusRing(skip);
  await expect(skip).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await page.keyboard.press("Tab");
  await expectVisibleFocusRing(
    page.getByRole("main").getByRole("link", { name: "Create a workspace" }).first(),
  );
});

test.describe("signed in", () => {
  test.use({ storageState: SIGNED_IN_STATE });

  test("offers the way to the workspace instead of the account buttons", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("link", { name: "Open your workspace" })).toHaveCount(3);
    await expect(page.getByRole("link", { name: "Create a workspace" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
    await page.getByRole("banner").getByRole("link", { name: "Open your workspace" }).click();
    await expect(page).toHaveURL(/\/w(\/|$)/);
  });
});
