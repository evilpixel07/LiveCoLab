import { expect, test } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";

test("a visitor opens the demo in one click and sees their edits in a second window", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("main").getByRole("link", { name: "Try the demo" }).first().click();
  await expect(page).toHaveURL(/\/w\/[^/]+\/c\/[^/]+$/);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("How much warmer");
  await expect(page.getByRole("note")).toContainText("It is deleted on");
  await expectNoAxeViolations(page);

  const second = await page.context().newPage();
  await second.goto(page.url());
  await expect(second.getByRole("heading", { level: 1 })).toContainText("How much warmer");
  const title = page.getByRole("textbox", { name: "Chart title" });
  await title.fill("Our warming world");
  await title.press("Enter");
  await expect(second.getByRole("heading", { level: 1 })).toContainText("Our warming world");
  await second.close();

  await page.getByRole("link", { name: "Charts", exact: true }).first().click();
  for (const name of [
    "The largest countries",
    "Do people in richer countries live longer?",
    "Every month since 2006",
    "The north warms faster than the south",
  ]) {
    await expect(page.getByRole("link", { name })).toBeVisible();
  }

  // The landing page now leads back to the same workspace instead of a new demo.
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Try the demo" }).first()).toBeHidden();
  await page.goto("/demo");
  await expect(page).toHaveURL(/\/w\/[^/]+$/);
});

test("a demo that cannot open says why and offers a way on", async ({ page }) => {
  await page.route("**/api/demo", (route) => route.fulfill({ status: 503, json: {} }));
  await page.goto("/demo");
  await expect(page.getByRole("alert")).toContainText("Every demo is in use");
  await expectNoAxeViolations(page);
  await page.unroute("**/api/demo");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page).toHaveURL(/\/c\//);
});
