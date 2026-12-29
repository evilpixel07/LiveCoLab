import { createHash, randomBytes } from "node:crypto";
import type {} from "@fastify/cookie";
import type { FastifyRequest } from "fastify";
import type { Db } from "../db.js";

/** Name of the cookie that carries the raw session token. */
export const SESSION_COOKIE = "livecolab_session";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Absolute session lifetime: 30 days from sign-in (PROPOSAL, ARCHITECTURE.md section 7). */
export const SESSION_ABSOLUTE_TTL_MS = 30 * DAY_MS;

/** Sliding idle lifetime: a session unused for 7 days expires (PROPOSAL, ARCHITECTURE.md section 7). */
export const SESSION_IDLE_TTL_MS = 7 * DAY_MS;

/**
 * `last_seen_at` is written at most once per minute per session (PROPOSAL, PRD decisions),
 * so a burst of requests does not turn into a burst of writes.
 */
export const SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

/** SHA-256 of a session token, hex encoded. Only this value is stored in the database. */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Creates a random session token (32 bytes, base64url) and the hash to store for it. */
export function createSessionToken(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: hashSessionToken(token) };
}

/**
 * A new session's token and the row fields to store for it. Times come from the app clock,
 * not the database default, so idle and absolute expiry are measured on one clock.
 */
export function newSession(now = new Date()): {
  token: string;
  data: { tokenHash: string; createdAt: Date; lastSeenAt: Date; expiresAt: Date };
} {
  const { token, tokenHash } = createSessionToken();
  return {
    token,
    data: {
      tokenHash,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_TTL_MS),
    },
  };
}

export interface SessionUser {
  id: string;
  email: string;
  displayName: string;
  /** When a demo's guest is deleted; null for an account (PRD D74). */
  guestExpiresAt: Date | null;
}

export interface ActiveSession {
  sessionId: string;
  user: SessionUser;
}

/**
 * Returns the session and user for this raw token if the session is unrevoked, younger than
 * the absolute lifetime, and used within the idle lifetime; otherwise null. A valid lookup
 * counts as activity and moves `last_seen_at` forward (sliding idle expiry).
 */
export async function findActiveSession(
  db: Db,
  token: string,
  now = new Date(),
): Promise<ActiveSession | null> {
  const session = await db.session.findUnique({
    where: { tokenHash: hashSessionToken(token) },
    select: {
      id: true,
      revokedAt: true,
      expiresAt: true,
      lastSeenAt: true,
      user: { select: { id: true, email: true, displayName: true, guestExpiresAt: true } },
    },
  });
  if (
    session === null ||
    session.revokedAt !== null ||
    session.expiresAt.getTime() <= now.getTime() ||
    session.lastSeenAt.getTime() + SESSION_IDLE_TTL_MS <= now.getTime()
  ) {
    return null;
  }
  if (now.getTime() - session.lastSeenAt.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
    // Conditional on the row still being unrevoked, so a concurrent logout is never undone.
    await db.session.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { lastSeenAt: now },
    });
  }
  return { sessionId: session.id, user: session.user };
}

/** The active session for the request's session cookie, or null when it has none or it ended. */
export async function requestSession(
  db: Db,
  request: FastifyRequest,
): Promise<ActiveSession | null> {
  const token = request.cookies[SESSION_COOKIE];
  return token === undefined ? null : findActiveSession(db, token);
}
