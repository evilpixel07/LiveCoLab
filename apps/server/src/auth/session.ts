import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db.js";

/** Name of the cookie that carries the raw session token. */
export const SESSION_COOKIE = "livecolab_session";

/** Absolute session lifetime: 30 days (PROPOSAL, ARCHITECTURE.md section 7). */
export const SESSION_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** SHA-256 of a session token, hex encoded. Only this value is stored in the database. */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Creates a random session token (32 bytes, base64url) and the hash to store for it. */
export function createSessionToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashSessionToken(token) };
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
}

/**
 * Returns the user of an unrevoked, unexpired session for this raw token, or null.
 * The sliding idle expiry and `last_seen_at` updates come with login and logout.
 */
export async function findSessionUser(db: Db, token: string): Promise<SessionUser | null> {
  const session = await db.session.findUnique({
    where: { tokenHash: hashSessionToken(token) },
    select: {
      revokedAt: true,
      expiresAt: true,
      user: { select: { id: true, email: true, displayName: true } },
    },
  });
  if (session === null || session.revokedAt !== null || session.expiresAt <= new Date()) {
    return null;
  }
  return session.user;
}
