import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Written by auth.setup.ts before the other tests run; kept out of git.
const authDir = new URL(".auth/", import.meta.url);

/** Cookies of the shared signed-in account, for tests of signed-in screens. */
export const SIGNED_IN_STATE = fileURLToPath(new URL("state.json", authDir));

/** The shared account's email and workspace, for tests that need an existing account. */
export const SHARED_ACCOUNT_FILE = fileURLToPath(new URL("account.json", authDir));

interface SharedAccount {
  email: string;
  workspaceId: string;
}

function sharedAccount(): SharedAccount {
  return JSON.parse(readFileSync(SHARED_ACCOUNT_FILE, "utf8")) as SharedAccount;
}

export function sharedAccountEmail(): string {
  return sharedAccount().email;
}

/** The overview of the shared account's workspace, where the account is admin. */
export function sharedWorkspacePath(): string {
  return `/w/${sharedAccount().workspaceId}`;
}
