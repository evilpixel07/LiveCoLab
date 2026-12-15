import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type { AuthRateLimits } from "../auth/routes.js";

/** The public origin server tests configure (`AppOptions.appOrigin`); never a real host. */
export const TEST_APP_ORIGIN = "https://livecolab.test";

/** Limits high enough that tests about other behavior never reach them. */
export const NO_AUTH_RATE_LIMITS: AuthRateLimits = {
  loginFailuresPerIpAndEmail: { max: 1_000_000, timeWindowMs: 60_000 },
  loginPerIp: { max: 1_000_000, timeWindowMs: 60_000 },
  registerPerIp: { max: 1_000_000, timeWindowMs: 60_000 },
};

export interface CsrfPair {
  token: string;
  /** The CSRF secret cookie, to send back with the token. */
  cookies: Record<string, string>;
}

/** Fetches a CSRF token the way a browser client does on its first request. */
export async function getCsrf(app: FastifyInstance): Promise<CsrfPair> {
  const response = await app.inject({ method: "GET", url: "/api/auth/csrf" });
  if (response.statusCode !== 200) {
    throw new Error(`GET /api/auth/csrf returned ${response.statusCode}`);
  }
  const cookies = Object.fromEntries(response.cookies.map((c) => [c.name, c.value]));
  return { token: response.json<{ token: string }>().token, cookies };
}

/** Sends a state-changing request with a fresh, valid CSRF token and its secret cookie. */
export async function injectWithCsrf(
  app: FastifyInstance,
  options: InjectOptions & { cookies?: Record<string, string> },
): Promise<LightMyRequestResponse> {
  const csrf = await getCsrf(app);
  return app.inject({
    ...options,
    headers: { ...options.headers, "x-csrf-token": csrf.token },
    cookies: { ...csrf.cookies, ...options.cookies },
  });
}

/** Returns the value of the named cookie set by a response, or throws if it is missing. */
export function cookieValue(response: LightMyRequestResponse, name: string): string {
  const value = response.cookies.find((c) => c.name === name)?.value;
  if (value === undefined) throw new Error(`response did not set the ${name} cookie`);
  return value;
}

/**
 * A multipart/form-data body with one file part, as a browser sends a file input. `before` adds
 * parts ahead of it (such as an upload's `sheet` field) and `extra` parts after it.
 */
/** A further part of a multipart body: a text field, or a file when `fileName` is set. */
export interface MultipartPart {
  field: string;
  fileName?: string;
  content: string;
}

export function multipartFile(
  fileName: string,
  content: Buffer | string,
  {
    field = "file",
    before = [],
    extra = [],
  }: {
    field?: string;
    before?: MultipartPart[];
    extra?: MultipartPart[];
  } = {},
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----livecolab${Math.random().toString(16).slice(2)}`;
  const part = (name: string, file: string | undefined, body: Buffer | string) =>
    Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"` +
          // Like a browser: a file part has a name and a type, a text field neither.
          (file === undefined
            ? "\r\n\r\n"
            : `; filename="${file}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      ),
      Buffer.isBuffer(body) ? body : Buffer.from(body),
      Buffer.from("\r\n"),
    ]);
  const payload = Buffer.concat([
    ...before.map((item) => part(item.field, item.fileName, item.content)),
    part(field, fileName, content),
    ...extra.map((item) => part(item.field, item.fileName, item.content)),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  return { payload, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}
