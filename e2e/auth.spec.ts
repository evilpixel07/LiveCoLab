import type { Locator, Page } from "@playwright/test";
import { expectNoAxeViolations, expectVisibleFocusRing } from "./a11y";
import { sharedAccountEmail } from "./auth-state";
import { expect, test } from "./fixtures";

// Every test starts signed out. Registration is limited to 5 per hour per IP, so only the
// tests that must create an account register one.

const INVALID_CREDENTIALS = "The email or password is incorrect.";
const RATE_LIMITED = "Too many failed sign-in attempts. Try again later.";

function uniqueEmail(label: string): string {
  return `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
}

/** Waits for the next response from an auth endpoint and returns its status. */
function nextStatus(page: Page, endpoint: string): Promise<number> {
  return page
    .waitForResponse((response) => response.url().endsWith(endpoint))
    .then((response) => response.status());
}

/**
 * Presses Tab until the target has focus. After a screen change the browser decides where
 * the next Tab starts, so this allows a few presses instead of assuming one.
 */
async function tabTo(page: Page, target: Locator) {
  for (let presses = 0; presses < 6; presses += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  await expect(target).toBeFocused();
}

test.describe("sign-in and registration at 1440 px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("registers, signs out, and signs back in", async ({ page }) => {
    const email = uniqueEmail("register");
    const password = "a long enough password";
    let csrfFetches = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/api/auth/csrf")) csrfFetches += 1;
    });

    // Signed-out visitors to app routes go to the sign-in screen.
    await page.goto("/w");
    await expect(page).toHaveURL(/\/signin$/);
    await page.getByRole("link", { name: "Create an account" }).click();
    await expect(page).toHaveURL(/\/register$/);
    // The address changes just before the form does, and both forms have an email field.
    await expect(
      page.getByRole("heading", { level: 1, name: "Create your account" }),
    ).toBeVisible();

    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Display name").fill("Ada Lovelace");
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    // A new account has no workspace yet, so it lands on the create-workspace screen.
    await expect(page).toHaveURL(/\/w$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Create your workspace" }),
    ).toBeVisible();

    const menu = page.getByRole("button", { name: "Account menu" });
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".auth-top").getByText("Ada Lovelace")).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/signin$/);
    await page.goto("/w");
    await expect(page).toHaveURL(/\/signin$/);
    // The CSRF token is fetched on demand: for registering, and again after it for signing out.
    expect(csrfFetches).toBe(2);

    // The session changed at sign-out, so a failed sign-in fetches a new token and keeps it.
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("not the password");
    const status = nextStatus(page, "/api/auth/login");
    await page.getByRole("button", { name: "Sign in" }).click();
    expect(await status).toBe(401);
    expect(csrfFetches).toBe(3);

    // Without its secret cookie the cached token is rejected; the client fetches a fresh token
    // and retries once, so the sign-in succeeds.
    await page.context().clearCookies({ name: "livecolab_csrf" });
    const loginStatuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/api/auth/login")) loginStatuses.push(response.status());
    });
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    // A new account has no workspace yet, so it lands on the create-workspace screen.
    await expect(page).toHaveURL(/\/w$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Create your workspace" }),
    ).toBeVisible();
    expect(loginStatuses).toEqual([403, 200]);
    expect(csrfFetches).toBe(4);
  });

  test("shows the server's generic error for a wrong password and its rate-limit message", async ({
    page,
  }) => {
    const email = sharedAccountEmail();
    await page.goto("/signin");
    const alert = page.getByRole("alert");

    // An unknown email gets the same message as a wrong password.
    await page.getByLabel("Email").fill(uniqueEmail("unknown"));
    await page.getByLabel("Password").fill("not the password");
    let status = nextStatus(page, "/api/auth/login");
    await page.getByRole("button", { name: "Sign in" }).click();
    expect(await status).toBe(401);
    await expect(alert).toHaveText(INVALID_CREDENTIALS);

    await page.getByLabel("Email").fill(email);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      status = nextStatus(page, "/api/auth/login");
      await page.getByRole("button", { name: "Sign in" }).click();
      expect(await status, `attempt ${attempt}`).toBe(401);
      await expect(alert).toHaveText(INVALID_CREDENTIALS);
    }
    await expect(page).toHaveURL(/\/signin$/);

    // The sixth failure within a minute is refused with 429 and the server's message.
    status = nextStatus(page, "/api/auth/login");
    await page.getByRole("button", { name: "Sign in" }).click();
    expect(await status).toBe(429);
    await expect(alert).toHaveText(RATE_LIMITED);
  });

  test("shows inline errors next to the fields", async ({ page }) => {
    const registerRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/auth/register")) registerRequests.push(request.url());
    });
    await page.goto("/register");
    const email = page.getByLabel("Email");
    const displayName = page.getByLabel("Display name");
    const password = page.getByLabel("Password");

    await email.fill("not-an-email");
    await displayName.fill("Al");
    await password.fill("7-chars");
    await page.getByRole("button", { name: "Create account" }).click();

    // Client checks match the server's limits, so nothing is sent.
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await expect(email).toHaveAccessibleDescription("Enter a valid email address.");
    await expect(displayName).toHaveAccessibleDescription(
      "Shown to people in your workspaces. 3 to 80 characters. Use a display name of at least 3 characters.",
    );
    await expect(password).toHaveAttribute("aria-invalid", "true");
    await expect(password).toHaveAccessibleDescription(
      "At least 8 characters. Use at least 8 characters.",
    );
    await expect(email).toBeFocused();
    expect(registerRequests).toEqual([]);
    await expectNoAxeViolations(page);

    // Fixing a field clears its error as the user types.
    // The shortest allowed values pass: an 8-character password and a 3-character name.
    await password.fill("8 chars!");
    await expect(password).not.toHaveAttribute("aria-invalid", "true");
    await expect(password).toHaveAccessibleDescription("At least 8 characters.");
    await displayName.fill("Ada");
    await expect(displayName).not.toHaveAttribute("aria-invalid", "true");

    // A taken email comes back from the server and shows next to the email field; the server
    // accepts the other fields.
    await email.fill(sharedAccountEmail());
    const status = nextStatus(page, "/api/auth/register");
    await page.getByRole("button", { name: "Create account" }).click();
    expect(await status).toBe(409);
    await expect(displayName).not.toHaveAttribute("aria-invalid", "true");
    await expect(password).not.toHaveAttribute("aria-invalid", "true");
    await expect(email).toHaveAccessibleDescription(
      "Could not create the account with this email.",
    );
    await expect(email).toBeFocused();
    await expect(page).toHaveURL(/\/register$/);
  });

  test("passes axe on both screens", async ({ page }) => {
    await page.goto("/signin");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expectNoAxeViolations(page);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByLabel("Email")).toHaveAccessibleDescription("Enter an email address.");
    await expectNoAxeViolations(page);

    await page.goto("/register");
    await expect(
      page.getByRole("heading", { level: 1, name: "Create your account" }),
    ).toBeVisible();
    await expectNoAxeViolations(page);
  });

  test("shows and hides the password, and ticks its hint once it is long enough", async ({
    page,
  }) => {
    await page.goto("/register");
    const password = page.getByLabel("Password");
    const hint = page.getByText("At least 8 characters.");
    await password.fill("7-chars");
    await expect(hint.locator("svg")).toHaveCount(0);
    await password.fill("8 chars!");
    await expect(hint.locator("svg")).toHaveCount(1);

    await expect(password).toHaveAttribute("type", "password");
    await page.getByRole("button", { name: "Show password" }).click();
    await expect(password).toHaveAttribute("type", "text");
    await expect(password).toHaveValue("8 chars!");
    await expectNoAxeViolations(page);
    await page.getByRole("button", { name: "Hide password" }).click();
    await expect(password).toHaveAttribute("type", "password");
  });

  test("offers the demo on both screens, but not to someone with an invite", async ({ page }) => {
    const demo = page.getByRole("link", { name: "Try the demo" });
    for (const path of ["/signin", "/register"]) {
      await page.goto(path);
      await expect(demo).toHaveAttribute("href", "/demo");
      await page.goto(`${path}?next=/invite/${"a".repeat(43)}`);
      await expect(
        page.getByText("Sign in or create an account to accept your invite."),
      ).toBeVisible();
      await expect(demo).toHaveCount(0);
    }
  });

  test("puts the visitor's name on their cursor and paints bars as they type", async ({ page }) => {
    await page.goto("/register");
    const mine = page.locator('.live-bar[data-owner="you"]');
    await expect(page.locator('.live-cursor[data-owner="you"]')).toHaveText("You");
    await page.getByLabel("Display name").pressSequentially("Grace");
    await expect(page.locator('.live-cursor[data-owner="you"]')).toHaveText("Grace");
    await expect.poll(() => mine.count()).toBeGreaterThan(1);
  });

  test("lets the pointer redraw the bars, and pauses the scripted people", async ({ page }) => {
    await page.goto("/signin");
    const wall = page.locator(".live-wall");
    const people = page.locator('.live-cursor:not([data-owner="you"])');
    const places = () =>
      people.evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).style.transform));
    const before = await places();
    await expect.poll(places).not.toEqual(before);

    await page.getByRole("button", { name: "Pause the picture" }).click();
    await expect(page.getByRole("button", { name: "Play the picture" })).toBeVisible();
    const paused = await places();
    const box = await wall.boundingBox();
    if (box === null) throw new Error("The wall is not shown.");
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.1);
    // 90% of the way up, on a wall that reads 200 at the top.
    const bar = page.locator(".live-bar").nth(19);
    await expect(bar).toHaveAttribute("data-owner", "you");
    await expect(bar).toHaveText("180");
    expect(await places()).toEqual(paused);
  });

  test("stands still with reduced motion, and fits a phone", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/register");
    const wall = page.locator(".live-wall");
    await expect(page.locator('.live-bar[data-owner="mira"]')).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Pause the picture" })).toBeHidden();
    const before = await wall.innerHTML();
    await page.waitForTimeout(700);
    expect(await wall.innerHTML()).toBe(before);

    await page.setViewportSize({ width: 360, height: 740 });
    await expect(page.getByLabel("Email")).toBeInViewport();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    await expectNoAxeViolations(page);
  });

  test("can be completed with the keyboard only", async ({ page }) => {
    const email = uniqueEmail("keyboard");
    const password = "typed on the keyboard";
    await page.goto("/register");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByRole("link", { name: "LiveCoLab" }));
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByLabel("Email"));
    await page.keyboard.type(email);
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Display name")).toBeFocused();
    await page.keyboard.type("Keyboard user");
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Password")).toBeFocused();
    await page.keyboard.type(password);
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByRole("button", { name: "Show password" }));
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByRole("button", { name: "Create account" }));
    await page.keyboard.press("Enter");
    // A new account has no workspace yet, so it lands on the create-workspace screen.
    await expect(page).toHaveURL(/\/w$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Create your workspace" }),
    ).toBeVisible();

    const menu = page.getByRole("button", { name: "Account menu" });
    await tabTo(page, menu);
    await expectVisibleFocusRing(menu);
    await page.keyboard.press("Enter");
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(menu).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await expectVisibleFocusRing(page.getByRole("button", { name: "Sign out" }));
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/signin$/);

    await tabTo(page, page.getByLabel("Email"));
    await page.keyboard.type(email);
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Password")).toBeFocused();
    await page.keyboard.type(password);
    await page.keyboard.press("Enter");
    // A new account has no workspace yet, so it lands on the create-workspace screen.
    await expect(page).toHaveURL(/\/w$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Create your workspace" }),
    ).toBeVisible();
  });
});
