import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, test as setup } from "@playwright/test";
import { SHARED_ACCOUNT_FILE, SIGNED_IN_STATE } from "./auth-state";

// Registers one account with one workspace through the API and saves its cookies. Registration is limited to
// 5 per hour per IP, so signed-in tests reuse this account instead of each registering.
setup("register the shared signed-in account", async ({ page }) => {
  const email = `shared-${Date.now()}@example.test`;
  const csrf = await page.request.get("/api/auth/csrf");
  expect(csrf.status()).toBe(200);
  const { token } = (await csrf.json()) as { token: string };
  const response = await page.request.post("/api/auth/register", {
    headers: { "x-csrf-token": token },
    data: { email, displayName: "Shared tester", password: randomBytes(16).toString("base64url") },
  });
  expect(response.status()).toBe(201);
  const created = await page.request.post("/api/workspaces", {
    headers: { "x-csrf-token": token },
    data: { name: "Shared workspace" },
  });
  expect(created.status()).toBe(201);
  const { workspace } = (await created.json()) as { workspace: { id: string } };
  mkdirSync(dirname(SIGNED_IN_STATE), { recursive: true });
  await page.context().storageState({ path: SIGNED_IN_STATE });
  writeFileSync(SHARED_ACCOUNT_FILE, JSON.stringify({ email, workspaceId: workspace.id }));
});
