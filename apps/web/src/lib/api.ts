/** A server response: the HTTP status and the parsed JSON body (null when the body is empty). */
export interface ApiResponse {
  status: number;
  body: unknown;
}

/** Error codes the server sends with a 403 when the CSRF token or its secret cookie is bad. */
const CSRF_ERROR_CODES: ReadonlySet<unknown> = new Set([
  "FST_CSRF_MISSING_SECRET",
  "FST_CSRF_INVALID_TOKEN",
]);

let csrfToken: Promise<string> | null = null;

async function fetchCsrfToken(): Promise<string> {
  const response = await fetch("/api/auth/csrf", { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`CSRF token request failed with status ${response.status}`);
  }
  const body = (await response.json()) as { token?: unknown };
  if (typeof body.token !== "string") {
    throw new Error("CSRF token missing from the response");
  }
  return body.token;
}

/**
 * The CSRF token for `x-csrf-token`. Fetched when a mutation first needs it, because the
 * response also sets the secret cookie the token is checked against, and cached until cleared.
 */
function getCsrfToken(): Promise<string> {
  csrfToken ??= fetchCsrfToken().catch((err: unknown) => {
    csrfToken = null;
    throw err;
  });
  return csrfToken;
}

/**
 * Drops the cached CSRF token, so the next mutation fetches a fresh one. Called when the
 * session changes and when the server rejects the token (PRD decision D14).
 */
export function clearCsrfToken(): void {
  csrfToken = null;
}

function errorField(body: unknown, field: "code" | "error"): unknown {
  return typeof body === "object" && body !== null && field in body
    ? (body as Record<string, unknown>)[field]
    : undefined;
}

function isCsrfRejection({ status, body }: ApiResponse): boolean {
  return status === 403 && CSRF_ERROR_CODES.has(errorField(body, "code"));
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The server answers `unauthenticated` when the session has ended; its token goes with it. */
function clearTokenIfSessionEnded(response: ApiResponse): void {
  if (response.status === 401 && errorField(response.body, "error") === "unauthenticated") {
    clearCsrfToken();
  }
}

/** GETs JSON. Rejects only when the server cannot be reached. */
export async function getJson(path: string): Promise<ApiResponse> {
  const fetched = await fetch(path, { headers: { accept: "application/json" } });
  const response = { status: fetched.status, body: await readBody(fetched) };
  clearTokenIfSessionEnded(response);
  return response;
}

type Mutation = "POST" | "PUT" | "PATCH" | "DELETE";

async function sendWithToken(
  method: Mutation,
  path: string,
  body?: object | FormData,
): Promise<ApiResponse> {
  const token = await getCsrfToken();
  // The browser sets a form's multipart content type, with its boundary, itself.
  const response = await fetch(path, {
    method,
    headers:
      body === undefined || body instanceof FormData
        ? { "x-csrf-token": token }
        : { "content-type": "application/json", "x-csrf-token": token },
    body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await readBody(response) };
}

/** Sends a mutation, retrying a CSRF rejection once with a fresh token (see `postJson`). */
async function mutate(method: Mutation, path: string, body?: object | FormData) {
  let response = await sendWithToken(method, path, body);
  if (isCsrfRejection(response)) {
    clearCsrfToken();
    response = await sendWithToken(method, path, body);
    if (isCsrfRejection(response)) clearCsrfToken();
  }
  clearTokenIfSessionEnded(response);
  return response;
}

/**
 * POSTs a JSON body with the CSRF token. Rejects only when the server cannot be reached.
 *
 * A CSRF rejection is retried once with a fresh token: the server refuses it before the route
 * runs, so nothing has changed, and the cause (an expired or missing secret cookie) is not the
 * user's to fix. A second rejection is returned to the caller. Other failures are not retried.
 */
export async function postJson(path: string, body: object = {}): Promise<ApiResponse> {
  return mutate("POST", path, body);
}

/** POSTs a multipart form, such as a file upload, with the CSRF token (see `postJson`). */
export async function postForm(path: string, form: FormData): Promise<ApiResponse> {
  return mutate("POST", path, form);
}

/** DELETEs without a body, with the CSRF token. Rejects only when the server cannot be reached. */
export async function deleteJson(path: string): Promise<ApiResponse> {
  return mutate("DELETE", path);
}

/** PATCHes a JSON body with the CSRF token (see `postJson`). */
export async function patchJson(path: string, body: object): Promise<ApiResponse> {
  return mutate("PATCH", path, body);
}

/** PUTs a JSON body with the CSRF token (see `postJson`). */
export async function putJson(path: string, body: object): Promise<ApiResponse> {
  return mutate("PUT", path, body);
}

/** The plain-language `message` a refusal carries (such as a limit reached), or `fallback`. */
export function serverMessage(body: unknown, fallback: string): string {
  if (typeof body === "object" && body !== null && "message" in body) {
    const { message } = body as { message: unknown };
    if (typeof message === "string" && message !== "") return message;
  }
  return fallback;
}
