import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// The workspace needs a session; the sign-in screens are checked after signing out.
test.use({ storageState: SIGNED_IN_STATE });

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
    // Signed out, the session check answers 401, which the browser logs as a failed load.
    const signedOutCheck = message.location().url.endsWith("/api/auth/me");
    if (message.type() === "error" && !signedOutCheck) consoleErrors.push(message.text());
  });

  async function visit(path: string, heading: string) {
    const response = await page.goto(path);
    const csp = response?.headers()["content-security-policy"] ?? "";
    expect(csp, path).toContain("default-src 'self'");
    expect(csp, path).toContain("script-src 'self'");
    expect(csp, path).toContain("style-src 'self'");
    await expect(page.getByRole("heading", { level: 1, name: heading }), path).toBeVisible();
    expect(
      await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
      path,
    ).toEqual([]);
  }

  /** The self-hosted fonts that the page uses and that arrived, so were not blocked. */
  const loadedFonts = () =>
    page.evaluate(async () => {
      await document.fonts.ready;
      const loaded = [...document.fonts].filter(({ status }) => status === "loaded");
      return [...new Set(loaded.map(({ family }) => family.replaceAll('"', "")))].sort();
    });
  const LIVE_FONTS = ["Figtree Variable", "Unbounded Variable"];

  await visit("/", "Build charts together, in real time.");
  expect(await loadedFonts()).toEqual(LIVE_FONTS);
  await visit(sharedWorkspacePath(), "Charts");
  expect(await loadedFonts()).toEqual(["Inter Variable"]);
  await page.context().clearCookies();
  await visit("/signin", "Sign in");
  await visit("/register", "Create your account");
  expect(await loadedFonts()).toEqual(LIVE_FONTS);

  expect(consoleErrors).toEqual([]);
});

test("the signed-in app opens a same-origin WebSocket that the server accepts", async ({
  page,
  baseURL,
}) => {
  const opened = page.waitForEvent(
    "websocket",
    (ws) => new URL(ws.url()).pathname === "/socket.io/",
  );
  await page.goto(sharedWorkspacePath());
  const ws = await opened;

  const socketUrl = new URL(ws.url());
  expect(socketUrl.protocol).toBe("ws:");
  expect(socketUrl.host).toBe(new URL(baseURL ?? "").host);
  expect(socketUrl.searchParams.get("transport")).toBe("websocket");
  // "40{...}" is Socket.IO's connect reply: the server accepted the session cookie and Origin.
  await ws.waitForEvent("framereceived", {
    predicate: (frame) => String(frame.payload).startsWith("40"),
  });
});
