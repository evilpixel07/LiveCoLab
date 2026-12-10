import "./zod-config.js";

/** Product name shared by the server and web app. */
export const APP_NAME = "LiveCoLab";

export { displayNameSchema, emailSchema, passwordSchema } from "./auth.js";
export {
  INVITE_INVALID_MESSAGE,
  INVITE_TTL_MS,
  inviteAcceptResponseSchema,
  inviteCreateBodySchema,
  inviteCreatedResponseSchema,
  inviteListResponseSchema,
  invitePreviewResponseSchema,
  inviteTokenSchema,
  type InvitePreview,
  type InviteSummary,
} from "./invites.js";
export {
  workspaceBodySchema,
  workspaceListResponseSchema,
  workspaceNameSchema,
  workspaceResponseSchema,
  WORKSPACE_ROLES,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "./workspaces.js";
