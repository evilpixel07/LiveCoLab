import type { APIRequestContext } from "@playwright/test";
import { SIGNED_IN_STATE, sharedWorkspacePath } from "./auth-state";
import { expect, test } from "./fixtures";

// Text that looks like markup (V-SEC-08-1): in a title, a cell, and a comment it
// is shown as it was typed, to members and through a public link, and never becomes an element.

test.use({ storageState: SIGNED_IN_STATE, reducedMotion: "reduce" });

const MARKUP = '<img src="x-markup" onerror="window.ran=1"><script>window.ran=1</script>';

async function send(request: APIRequestContext, path: string, data: object) {
  const { token } = (await (await request.get("/api/auth/csrf")).json()) as { token: string };
  const response = await request.post(path, { headers: { "x-csrf-token": token }, data });
  expect(response.ok(), await response.text()).toBe(true);
  return response;
}

test("text that looks like markup is shown as text everywhere", async ({ page, browser }) => {
  const workspaceId = sharedWorkspacePath().split("/").at(-1) ?? "";
  const created = await send(page.request, `/api/workspaces/${workspaceId}/charts`, {
    type: "bar",
    title: MARKUP,
  });
  const { chart } = (await created.json()) as { chart: { id: string; dataset: { id: string } } };
  const snapshot = (await (await page.request.get(`/api/charts/${chart.id}`)).json()) as {
    columns: { id: string; name: string }[];
    rows: { id: string }[];
  };
  const visits = snapshot.columns.find((column) => column.name === "Visits")?.id;
  await send(page.request, `/api/charts/${chart.id}/annotations`, {
    anchor: { kind: "point", rowId: snapshot.rows[0]?.id, seriesKey: visits },
    body: MARKUP,
  });
  const link = (await (
    await send(page.request, `/api/charts/${chart.id}/share-links`, {
      type: "link",
      audience: "public",
    })
  ).json()) as { url: string };

  await page.goto(`${sharedWorkspacePath()}/c/${chart.id}`);
  await expect(page.getByRole("banner").getByRole("status")).toHaveText("Saved");
  const cell = page
    .getByRole("region", { name: "Sample data rows" })
    .getByLabel("Month, January", { exact: true });
  await cell.fill(MARKUP);
  await cell.press("Enter");
  await expect(page.getByRole("banner").getByRole("status")).toHaveText("Saved");
  await expect(page.getByRole("button", { name: `Delete ${MARKUP}` })).toBeVisible();
  await page.mouse.move(700, 350);
  expect(await page.locator('img[src="x-markup"]').count()).toBe(0);
  expect(await page.evaluate(() => "ran" in window)).toBe(false);

  const visitor = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const shared = await visitor.newPage();
    await shared.goto(new URL(link.url).pathname);
    await expect(shared.getByText(MARKUP).first()).toBeVisible();
    expect(await shared.locator('img[src="x-markup"]').count()).toBe(0);
    expect(await shared.evaluate(() => "ran" in window)).toBe(false);
  } finally {
    await visitor.close();
  }
});
