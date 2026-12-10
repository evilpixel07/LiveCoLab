import type { FastifyRequest } from "fastify";

// Invite tokens travel in URL paths (`/invite/<token>`, `/api/invites/<token>[/accept]`) and in
// the sign-in return path (`?next=%2Finvite%2F<token>`).
// Logs must never hold tokens (ARCHITECTURE.md section 7), so request URLs are logged without them.
const TOKEN_IN_PATH =
  /((?:\/|%2F)(?:api(?:\/|%2F)invites|invite)(?:\/|%2F))[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gi;

/** The URL with any invite token replaced by `[redacted]`. */
export function redactUrl(url: string): string {
  return url.replace(TOKEN_IN_PATH, "$1[redacted]");
}

/** Fastify's default request log fields, with the URL redacted. */
export function serializeRequest(request: FastifyRequest) {
  return {
    method: request.method,
    url: redactUrl(request.url),
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket.remotePort,
  };
}
