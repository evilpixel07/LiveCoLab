import { expect, test } from "./fixtures";

test("opens / in two isolated browser contexts", async ({ twoContexts }) => {
  const { a, b } = twoContexts;

  await Promise.all([a.page.goto("/"), b.page.goto("/")]);
  for (const { page } of [a, b]) {
    await expect(page).toHaveTitle("LiveCoLab: build charts together, in real time");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  }

  // A cookie set in one context must not be visible in the other.
  await a.context.addCookies([{ name: "probe", value: "a", url: a.page.url() }]);
  expect(await a.context.cookies()).toHaveLength(1);
  expect(await b.context.cookies()).toHaveLength(0);
});
