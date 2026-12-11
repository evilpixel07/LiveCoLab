import { clearCsrfToken, postJson } from "../lib/api";
import type { ApiResponse } from "../lib/api";
import { parseUser } from "./AuthContext";
import type { User } from "./AuthContext";

/**
 * Registers or signs in. On success a new session starts, so the cached CSRF token is dropped
 * and the next mutation fetches a fresh one.
 */
export async function startSession(
  endpoint: "/api/auth/register" | "/api/auth/login",
  values: object,
): Promise<{ user: User | null; response: ApiResponse }> {
  const response = await postJson(endpoint, values);
  const user = response.status === 200 || response.status === 201 ? parseUser(response.body) : null;
  if (user !== null) clearCsrfToken();
  return { user, response };
}

/**
 * Signs out. True when the session has ended: 204, or 401 when it had already ended. Either
 * way the cached CSRF token is dropped.
 */
export async function endSession(): Promise<boolean> {
  const { status } = await postJson("/api/auth/logout");
  const ended = status === 204 || status === 401;
  if (ended) clearCsrfToken();
  return ended;
}

export interface OwnSignOut {
  /** Signs out from this tab. True when the session has ended, as for `endSession`. */
  run(): Promise<boolean>;
  /**
   * Wraps the session-ended handler so it does nothing while this tab's own sign-out runs or
   * after it succeeded: the logout route sends `session:revoked` to this tab's socket too, and a
   * voluntary sign-out is not a server-ended session.
   */
  guard(onEnded: () => void): () => void;
  /** Called when a new session starts. */
  reset(): void;
}

/** Tracks this tab's own sign-out. A failed sign-out re-arms the session-ended handler. */
export function ownSignOut(end: () => Promise<boolean> = endSession): OwnSignOut {
  let signingOut = false;
  return {
    async run() {
      signingOut = true;
      try {
        const ended = await end();
        if (!ended) signingOut = false;
        return ended;
      } catch (err) {
        signingOut = false;
        throw err;
      }
    },
    guard(onEnded) {
      return () => {
        if (!signingOut) onEnded();
      };
    },
    reset() {
      signingOut = false;
    },
  };
}
