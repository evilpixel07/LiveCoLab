import type { Page } from "@playwright/test";
import { expectNoAxeViolations } from "./a11y";
import { expect, test } from "./fixtures";

const WIDE = { width: 1440, height: 800 };
const CHAPTERS = ["import", "collaborate", "annotate"] as const;

test.use({ viewport: WIDE });

const stage = (page: Page) => page.locator(".scene-stage");
const posters = (page: Page) => page.locator("svg.poster");

/** Two drawn frames, after which the scene has answered the last scroll or resize. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))),
  );

async function openScene(page: Page): Promise<void> {
  await page.goto("/");
  await expect(stage(page)).toBeVisible();
  // Jumps are instant, so that a test never measures the middle of a smooth scroll.
  await page.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
  });
}

async function jumpTo(page: Page, chapter: string): Promise<void> {
  await page.evaluate((id) => document.getElementById(id)?.scrollIntoView(), chapter);
  await settle(page);
}

/** What the scene shows: every label with its place, and the drawing itself. */
async function sceneState(page: Page) {
  const labels = await stage(page).evaluate((node) =>
    [...node.querySelectorAll<HTMLElement>(":scope > div")]
      .filter((label) => !label.hidden)
      .map((label) => `${label.textContent} ${label.style.translate} ${label.style.opacity}`),
  );
  const image = await stage(page).screenshot();
  return { labels, image: image.toString("base64") };
}

const shownText = async (page: Page) =>
  (await sceneState(page)).labels.map((label) => label.replace(/ \S+px \S+px \S+$/, ""));

const CHART_LABELS = ["0", "50", "100", "150", "200", "Jan", "Feb", "Mar", "Apr"];

test("tells the same story forward, backward, after a jump, and after a resize", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openScene(page);
  await expect(page.locator("canvas")).toHaveCount(1);
  await expect(posters(page).first()).toBeHidden();
  expect(await shownText(page)).toEqual([]);

  // How it works leads to the finished bar chart.
  await page.getByRole("banner").getByRole("link", { name: "How it works" }).press("Enter");
  await settle(page);
  expect(await shownText(page)).toEqual(CHART_LABELS);
  const forward = new Map([["import", await sceneState(page)]]);

  await jumpTo(page, "collaborate");
  expect(await shownText(page)).toEqual([...CHART_LABELS, "March170 visits", "Mira", "Dev"]);
  forward.set("collaborate", await sceneState(page));
  await jumpTo(page, "annotate");
  expect(await shownText(page)).toEqual([...CHART_LABELS, "1"]);
  forward.set("annotate", await sceneState(page));
  const images = [...forward.values()].map(({ image }) => image);
  expect(new Set(images).size).toBe(CHAPTERS.length);

  // Back up in small steps, as with a wheel, then on to each chapter.
  await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
  });
  for (const chapter of [...CHAPTERS].reverse()) {
    for (let step = 0; step < 4; step += 1) {
      await page.evaluate(() => {
        window.scrollBy(0, -90);
      });
      await settle(page);
    }
    await jumpTo(page, chapter);
    expect(await sceneState(page), chapter).toEqual(forward.get(chapter));
  }

  // To the phone layout and back.
  await jumpTo(page, "collaborate");
  await page.setViewportSize({ width: 390, height: 800 });
  await settle(page);
  await expect(page.locator(".landing-scene .scene-stage")).toHaveCount(1);
  await page.setViewportSize(WIDE);
  await jumpTo(page, "collaborate");
  expect(await sceneState(page)).toEqual(forward.get("collaborate"));

  await expectNoAxeViolations(page);
  expect(errors).toEqual([]);
});

test("plays in the frame of the chapter in view on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await openScene(page);
  for (const chapter of CHAPTERS) {
    const frame = page.locator(`#${chapter} .landing-scene`);
    await frame.evaluate((node) => {
      node.scrollIntoView({ block: "center" });
    });
    await settle(page);
    await expect(frame.locator(".scene-stage")).toBeVisible();
    await expect(frame.locator("svg.poster")).toBeHidden();
    // One scene; the other chapters keep their pictures.
    await expect(posters(page).filter({ visible: true })).toHaveCount(4);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBe(0);
  }
  await expect(page.locator("canvas")).toHaveCount(1);
});

test("rests when nothing moves, out of view, and in a hidden tab", async ({ page }) => {
  await page.addInitScript(() => {
    const request = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      document.documentElement.dataset.frames = String(
        Number(document.documentElement.dataset.frames ?? 0) + 1,
      );
      return request(callback);
    };
  });
  /** Animation frames asked for in 400 ms, after any earlier movement has ended. */
  const frames = async () => {
    await page.waitForTimeout(200);
    const count = () => page.evaluate(() => Number(document.documentElement.dataset.frames ?? 0));
    const before = await count();
    await page.waitForTimeout(400);
    return (await count()) - before;
  };
  const setHidden = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);

  await openScene(page);
  expect(await frames(), "the opening's points drift").toBeGreaterThan(2);
  await setHidden(true);
  expect(await frames(), "hidden tab").toBe(0);
  await setHidden(false);
  expect(await frames(), "tab shown again").toBeGreaterThan(2);
  await jumpTo(page, "import");
  expect(await frames(), "a settled chart").toBe(0);

  // On a phone the opening leaves the window before the next frame comes in.
  await page.setViewportSize({ width: 360, height: 400 });
  await jumpTo(page, "import");
  const bottom = await stage(page).evaluate((node) => node.getBoundingClientRect().bottom);
  const header = await page.getByRole("banner").evaluate((node) => node.clientHeight);
  expect(bottom, "the opening is behind the header").toBeLessThanOrEqual(header);
  expect(await frames(), "out of view").toBe(0);
});

/** The page as it is without the scene: every picture, the actions, and the way to the chapters. */
async function expectPictures(page: Page): Promise<void> {
  await expect(posters(page).filter({ visible: true })).toHaveCount(5);
  await expect(page.locator("canvas")).toHaveCount(0);
  await page.getByRole("link", { name: "See how it works" }).press("Enter");
  await expect(
    page.getByRole("heading", { name: "Turn a dataset into a chart." }),
  ).toBeInViewport();
  await page.getByRole("banner").getByRole("link", { name: "Create a workspace" }).click();
  await expect(page).toHaveURL(/\/register$/);
}

/** Paths of the scene's script, as the page asks for them. */
function trackScene(page: Page): string[] {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (/\/scene-[^/]+\.js$/.test(request.url())) requests.push(request.url());
  });
  return requests;
}

test("keeps the settled pictures for people who ask for less motion", async ({ page }) => {
  const requests = trackScene(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/", { waitUntil: "networkidle" });
  expect(requests).toEqual([]);
  await expect(posters(page).filter({ visible: true })).toHaveCount(5);

  // The setting is followed while the page is open.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(stage(page)).toBeVisible();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(stage(page)).toHaveCount(0);
  await expectPictures(page);
});

test("falls back to the pictures when the WebGL context is lost", async ({ page }) => {
  await openScene(page);
  await jumpTo(page, "annotate");
  const place = () =>
    page.evaluate(() => [window.scrollY, document.documentElement.scrollHeight] as const);
  const before = await place();
  await page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    canvas?.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
  });
  await expect(page.locator("canvas")).toHaveCount(0);
  expect(await place(), "nothing moves on the page").toEqual(before);
  await expectPictures(page);
});

test("shows the pictures while the scene loads, and when it never does", async ({ page }) => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/scene-*.js", async (route) => {
    await held;
    await route.continue();
  });
  const requested = page.waitForRequest("**/scene-*.js");
  await page.goto("/");
  await requested;
  await expect(posters(page).filter({ visible: true })).toHaveCount(5);
  const height = () => page.evaluate(() => document.documentElement.scrollHeight);
  const before = await height();
  release();
  await expect(stage(page)).toBeVisible();
  expect(await height(), "its space was reserved").toBe(before);

  await page.unroute("**/scene-*.js");
  await page.route("**/scene-*.js", (route) => route.abort());
  await page.goto("/", { waitUntil: "networkidle" });
  await expectPictures(page);
});

test("works in a browser without WebGL", async ({ playwright, baseURL }) => {
  const browser = await playwright.chromium.launch({
    args: ["--disable-webgl", "--disable-3d-apis"],
  });
  try {
    const page = await browser.newPage({ viewport: WIDE, baseURL });
    const requests = trackScene(page);
    await page.goto("/", { waitUntil: "networkidle" });
    expect(await page.evaluate(() => document.createElement("canvas").getContext("webgl2"))).toBe(
      null,
    );
    expect(requests).toEqual([]);
    await expectPictures(page);
  } finally {
    await browser.close();
  }
});
