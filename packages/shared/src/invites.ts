import { z } from "zod";
import { WORKSPACE_ROLES, workspaceRoleSchema } from "./workspaces.js";

// Invite links (PRD decision D2): an admin copies a link with a role; it expires after 7 days.

/** Shown for an unknown, expired, used, or revoked invite. */
export const INVITE_INVALID_MESSAGE = "This invite is no longer valid.";

/** How long an invite link works after it is created. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** An invite token as it appears in a link: 32 random bytes, base64url without padding. */
export const inviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Body of `POST /api/workspaces/:id/invites`. */
export const inviteCreateBodySchema = z.strictObject({
  role: z.enum(WORKSPACE_ROLES, { error: "Choose viewer, editor, or admin." }),
});

export const INVITE_STATUSES = ["active", "used", "revoked", "expired"] as const;

/** An invite as its workspace's admins see it in the list. The token is never included. */
export const inviteSummarySchema = z.object({
  id: z.string(),
  role: workspaceRoleSchema,
  status: z.enum(INVITE_STATUSES),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type InviteSummary = z.infer<typeof inviteSummarySchema>;

/**
 * Response of `POST /api/workspaces/:id/invites`: the raw token and the link to copy, built by
 * the server from its configured public origin. Both are returned only this once.
 */
export const inviteCreatedResponseSchema = z.object({
  invite: inviteSummarySchema,
  token: inviteTokenSchema,
  link: z.url({ protocol: /^https?$/ }),
});

/** Response of `GET /api/workspaces/:id/invites`. */
export const inviteListResponseSchema = z.object({ invites: z.array(inviteSummarySchema) });

/**
 * Response of `GET /api/invites/:token`: the workspace and the role the invite grants, and the
 * caller's current role when they are already a member.
 */
export const invitePreviewResponseSchema = z.object({
  invite: z.object({
    workspaceId: z.string(),
    workspaceName: z.string(),
    role: workspaceRoleSchema,
    memberRole: workspaceRoleSchema.nullable(),
  }),
});
export type InvitePreview = z.infer<typeof invitePreviewResponseSchema>["invite"];

/** Response of `POST /api/invites/:token/accept`: the workspace and the caller's role in it. */
export const inviteAcceptResponseSchema = z.object({
  workspace: z.object({ id: z.string(), name: z.string(), role: workspaceRoleSchema }),
  alreadyMember: z.boolean(),
});
