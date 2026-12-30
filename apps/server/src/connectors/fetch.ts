import {
  API_FETCH_TIMEOUT_MS,
  API_MAX_REDIRECTS,
  API_RESPONSE_MAX_BYTES,
  APP_NAME,
  type ApiFailureCode,
} from "@livecolab/shared";

// The one way the server calls a provider (ARCHITECTURE.md section 11.3, SEC-10): only to the
// provider's allowlisted origins, with a time budget for the whole exchange, a cap on the bytes
// read, and redirects followed only within those origins.

export interface FetchLimits {
  /** The whole exchange, connection to last byte. Default `API_FETCH_TIMEOUT_MS` (10 s). */
  timeoutMs: number;
  /** Most response bytes read. Default `API_RESPONSE_MAX_BYTES` (5 MB). */
  maxBytes: number;
  /** Redirects followed within the allowed origins. Default `API_MAX_REDIRECTS` (3). */
  maxRedirects: number;
}

export const DEFAULT_FETCH_LIMITS: FetchLimits = {
  timeoutMs: API_FETCH_TIMEOUT_MS,
  maxBytes: API_RESPONSE_MAX_BYTES,
  maxRedirects: API_MAX_REDIRECTS,
};

/** A provider request that failed, with a message fit to show and to store. */
export interface ProviderFailure {
  code: ApiFailureCode;
  message: string;
  /** The HTTP status for `http_error`. */
  status?: number;
}

export type FetchResult = { ok: true; body: unknown } | { ok: false; failure: ProviderFailure };

/** Generic, with no user data; providers need no more. */
const USER_AGENT = `${APP_NAME}/1.0 (data connector)`;

function fail(code: ApiFailureCode, message: string, status?: number): FetchResult {
  return {
    ok: false,
    failure: status === undefined ? { code, message } : { code, message, status },
  };
}

export function failureMessage(code: ApiFailureCode, limits: FetchLimits, status?: number): string {
  switch (code) {
    case "timeout":
      return `The provider did not answer within ${limits.timeoutMs / 1000} seconds.`;
    case "too_large":
      return `The provider’s response is larger than ${limits.maxBytes / (1024 * 1024)} MB.`;
    case "http_error":
      if (status === 429) {
        return "The provider is getting too many requests from this server’s network. Try again later.";
      }
      return `The provider answered with an error (HTTP ${status ?? "error"}).`;
    case "redirect_refused":
      return "The provider redirected to another site, which is not allowed.";
    case "invalid_response":
      return "The provider’s response was not in the expected format.";
    case "network":
      return "Could not reach the provider.";
    case "no_rates":
      return "The provider has no rates for these currencies and dates.";
  }
}

/** A provider that could not be read is 502; a valid answer without rates is 422 (D47). */
export function failureStatus(failure: ProviderFailure): 422 | 502 {
  return failure.code === "no_rates" ? 422 : 502;
}

export function failureBody(failure: ProviderFailure) {
  return {
    error: failure.code === "no_rates" ? ("no_rates" as const) : ("provider_failed" as const),
    ...failure,
  };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/** Reads at most `maxBytes` of the body; null when there are more. */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * GETs `url` and parses its JSON body. `url` must be on one of `origins` (otherwise it throws:
 * the provider built it wrongly), and so must every
 * redirect, which is followed by hand (at most `maxRedirects`); a redirect anywhere else is
 * `redirect_refused` and is not requested. `timeoutMs` covers the whole exchange, body included.
 */
export async function fetchProviderJson(
  url: URL,
  origins: readonly string[],
  limits: FetchLimits = DEFAULT_FETCH_LIMITS,
): Promise<FetchResult> {
  const message = (code: ApiFailureCode, status?: number) => failureMessage(code, limits, status);
  // A provider builds its URLs from validated parameters; one outside its origins is a bug.
  if (!origins.includes(url.origin)) throw new Error("Provider URL is outside its origins.");
  const signal = AbortSignal.timeout(limits.timeoutMs);
  let current = url;
  try {
    for (let redirects = 0; ; redirects += 1) {
      const response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { accept: "application/json", "user-agent": USER_AGENT },
      });
      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        const next = location === null ? null : URL.parse(location, current.href);
        if (next === null || !origins.includes(next.origin)) {
          return fail("redirect_refused", message("redirect_refused"));
        }
        if (redirects >= limits.maxRedirects) {
          return fail("http_error", message("http_error", response.status), response.status);
        }
        current = next;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        return fail("http_error", message("http_error", response.status), response.status);
      }
      const bytes = await readCapped(response, limits.maxBytes);
      if (bytes === null) return fail("too_large", message("too_large"));
      try {
        return {
          ok: true,
          body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        };
      } catch {
        return fail("invalid_response", message("invalid_response"));
      }
    }
  } catch (err) {
    if (isTimeout(err) || signal.aborted) return fail("timeout", message("timeout"));
    return fail("network", message("network"));
  }
}
