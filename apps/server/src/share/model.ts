import { createHash, randomBytes } from "node:crypto";
import type { ShareLinkSummary } from "@livecolab/shared";
import type { Prisma } from "../generated/prisma/client.js";

/** A new link token: 32 random bytes. Only its hash is stored. */
export function newShareToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 of a link token, hex encoded. */
export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The links that work at `now`: not revoked and not expired. */
export function activeShareLink(now: Date) {
  return {
    revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  } satisfies Prisma.ShareLinkWhereInput;
}

/** What admins see of a link: never its token's hash. */
export const shareLinkSelect = {
  id: true,
  type: true,
  audience: true,
  name: true,
  createdAt: true,
  expiresAt: true,
  revokedAt: true,
  allowedOrigins: true,
  createdBy: { select: { id: true, displayName: true } },
} satisfies Prisma.ShareLinkSelect;

type StoredShareLink = Prisma.ShareLinkGetPayload<{ select: typeof shareLinkSelect }>;

function statusOf({ revokedAt, expiresAt }: StoredShareLink, now: Date) {
  if (revokedAt !== null) return "revoked";
  return expiresAt !== null && expiresAt.getTime() <= now.getTime() ? "expired" : "active";
}

export function shareLinkSummary(link: StoredShareLink, now: Date): ShareLinkSummary {
  const { id, type, audience, name, createdAt, createdBy, expiresAt, revokedAt } = link;
  const { allowedOrigins } = link;
  return {
    id,
    type,
    audience,
    name,
    status: statusOf(link, now),
    createdAt: createdAt.toISOString(),
    createdBy: createdBy === null ? null : { id: createdBy.id, name: createdBy.displayName },
    expiresAt: expiresAt?.toISOString() ?? null,
    revokedAt: revokedAt?.toISOString() ?? null,
    allowedOrigins,
  };
}
