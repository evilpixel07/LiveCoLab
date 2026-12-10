import {
  inviteAcceptResponseSchema,
  inviteCreatedResponseSchema,
  inviteListResponseSchema,
  invitePreviewResponseSchema,
  type InvitePreview,
  type InviteSummary,
  type WorkspaceRole,
} from "@livecolab/shared";

export type { InvitePreview, InviteSummary };

const INVITE_PATH = /^\/invite\/[A-Za-z0-9_-]{1,100}$/;

/** The app page for an invite token. */
export function invitePath(token: string): string {
  return `/invite/${encodeURIComponent(token)}`;
}

/** The full link an admin copies. */
export function inviteLink(token: string, origin = window.location.origin): string {
  return `${origin}${invitePath(token)}`;
}

/**
 * The page sign-in and registration return to. Only invite pages qualify, so `next` cannot
 * send a user to another site or any other page (PRD decisions).
 */
export function inviteReturnPath(next: string | null): string | null {
  return next !== null && INVITE_PATH.test(next) ? next : null;
}

/** `path` with `?next=` for the invite page to return to, when there is one. */
export function withNext(path: string, next: string | null): string {
  return next === null ? path : `${path}?next=${encodeURIComponent(next)}`;
}

export const ROLE_LABELS: Record<WorkspaceRole, string> = {
  viewer: "Viewer",
  editor: "Editor",
  admin: "Admin",
};

export function parseInvitePreview(body: unknown): InvitePreview | null {
  return invitePreviewResponseSchema.safeParse(body).data?.invite ?? null;
}

export function parseAcceptedWorkspaceId(body: unknown): string | null {
  return inviteAcceptResponseSchema.safeParse(body).data?.workspace.id ?? null;
}

export function parseCreatedInvite(body: unknown) {
  return inviteCreatedResponseSchema.safeParse(body).data ?? null;
}

export function parseInvites(body: unknown): InviteSummary[] | null {
  return inviteListResponseSchema.safeParse(body).data?.invites ?? null;
}
