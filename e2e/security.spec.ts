import { expect, test } from "./fixtures";

test("the built app renders under the strict CSP without violations", async ({ page }) => {
  // Collected from the first script on each page, before any app code runs.
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });

  for (const path of ["/", "/w/demo"]) {
    const response = await page.goto(path);
    const csp = response?.headers()["content-security-policy"] ?? "";
    expect(csp, path).toContain("default-src 'self'");
    expect(csp, path).toContain("script-src 'self'");
    expect(csp, path).toContain("style-src 'self'");
    await expect(page.getByRole("heading", { level: 1 }), path).toBeVisible();
  }

  // Styles applied and the self-hosted font loaded, so neither was blocked.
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
  expect(
    await page.evaluate(() => getComputedStyle(document.body).fontFamily.includes("Inter")),
  ).toBe(true);

  expect(
    await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
  ).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
