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
