import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

test.use({ viewport: { width: 1440, height: 800 } });

const wall = (page: Page) => page.locator(".landing-wall");
const bar = (page: Page, index: number) => wall(page).locator(".live-bar").nth(index);
const place = (page: Page, owner: string) =>
  wall(page)
    .locator(`.live-cursor[data-owner="${owner}"]`)
    .evaluate((node: HTMLElement) => node.style.transform);

/** Points at the middle of a bar's column, at a height given as a part of the wall's. */
async function pointAt(page: Page, index: number, height: number): Promise<void> {
  const box = await wall(page).boundingBox();
  if (box === null) throw new Error("no wall");
  await page.mouse.move(
    box.x + (box.width * (index + 0.5)) / 24,
    box.y + box.height * (1 - height),
    { steps: 3 },
  );
}

test("the hero's bars follow the visitor, beside people who can be paused", async ({ page }) => {
  await page.goto("/");
  await expect(wall(page).locator("svg.poster")).toBeHidden();
  await expect(wall(page).locator(".live-name")).toHaveText(["Mira", "Dev", "Ada", "You"]);
  const people = async () =>
    [await place(page, "mira"), await place(page, "dev"), await place(page, "ada")].join();
  const before = await people();
  await expect.poll(people).not.toBe(before);

  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  // Whoever was on the way comes to rest.
  await page.waitForTimeout(1500);
  const resting = await people();
  await page.waitForTimeout(500);
  expect(await people()).toBe(resting);

  await pointAt(page, 7, 0.5);
  await expect(bar(page, 7)).toHaveAttribute("data-owner", "you");
  await expect(bar(page, 7)).toHaveText(/^(9\d|10\d)$/);

  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(people).not.toBe(resting);
});

test("with less motion the hero's bars move only for the visitor", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/", { waitUntil: "networkidle" });
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeHidden();
  const before = await wall(page).innerHTML();
  await page.waitForTimeout(500);
  expect(await wall(page).innerHTML()).toBe(before);
  await pointAt(page, 7, 0.5);
  await expect(bar(page, 7)).toHaveAttribute("data-owner", "you");
});
