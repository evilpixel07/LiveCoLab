import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Written by auth.setup.ts before the other tests run; kept out of git.
const authDir = new URL(".auth/", import.meta.url);

/** Cookies of the shared signed-in account, for tests of signed-in screens. */
export const SIGNED_IN_STATE = fileURLToPath(new URL("state.json", authDir));

/** The shared account's email, for tests that need an existing account. */
export const SHARED_ACCOUNT_FILE = fileURLToPath(new URL("account.json", authDir));

export function sharedAccountEmail(): string {
  const { email } = JSON.parse(readFileSync(SHARED_ACCOUNT_FILE, "utf8")) as { email: string };
  return email;
}
