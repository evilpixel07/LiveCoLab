/** A server response: the HTTP status and the parsed JSON body (null when the body is empty). */
export interface ApiResponse {
  status: number;
  body: unknown;
}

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
 * The CSRF token for `x-csrf-token`. Fetched once, on the first mutation, because the response
 * also sets the secret cookie the token is checked against.
 */
function getCsrfToken(): Promise<string> {
  csrfToken ??= fetchCsrfToken().catch((err: unknown) => {
    csrfToken = null;
    throw err;
  });
  return csrfToken;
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

export async function getJson(path: string): Promise<ApiResponse> {
  const response = await fetch(path, { headers: { accept: "application/json" } });
  return { status: response.status, body: await readBody(response) };
}

/** POSTs a JSON body with the CSRF token. Rejects only when the server cannot be reached. */
export async function postJson(path: string, body: object = {}): Promise<ApiResponse> {
  const token = await getCsrfToken();
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": token },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await readBody(response) };
}
