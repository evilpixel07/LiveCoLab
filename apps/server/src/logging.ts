import type { FastifyRequest } from "fastify";

// Invite and share link tokens travel in URL paths (`/invite/<token>`, `/s/<token>`,
// `/embed/<token>`, `/api/invites/<token>[/accept]`, `/api/public/<token>/chart`) and in the
// sign-in return path (`?next=%2Finvite%2F<token>`).
// Logs must never hold tokens (ARCHITECTURE.md section 7), so request URLs are logged without them.
const TOKEN_IN_PATH =
  /((?:\/|%2F)(?:api(?:\/|%2F)(?:invites|public)|invite|s|embed)(?:\/|%2F))[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gi;

/** The URL with any token replaced by `[redacted]`. */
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
