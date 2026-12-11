import "./zod-config.js";

/** Product name shared by the server and web app. */
export const APP_NAME = "LiveCoLab";

export { displayNameSchema, emailSchema, passwordSchema } from "./auth.js";
export {
  CHART_TYPES,
  DEFAULT_CHART_TITLE,
  SAMPLE_DATA,
  SAMPLE_DATASET_NAME,
  chartCreateBodySchema,
  chartCreatedResponseSchema,
  chartListResponseSchema,
  chartTitleSchema,
  type ChartSummary,
  type ChartType,
} from "./charts.js";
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
  PERMISSION_ACTIONS,
  can,
  effectiveChartLevel,
  resourceWorkspaceId,
  type AuthoredResource,
  type ChartLevel,
  type ChartOverrideLevel,
  type ChartResource,
  type DatasetResource,
  type Membership,
  type PermissionAction,
  type Principal,
  type Resource,
  type TokenPrincipal,
  type UserPrincipal,
  type WorkspaceResource,
} from "./permissions/index.js";
export {
  chartJoinPayloadSchema,
  chartLeavePayloadSchema,
  type AccessChangedPayload,
  type ChartJoinAck,
  type ChartLeaveAck,
  type ChartRoomErrorCode,
} from "./realtime.js";
export {
  workspaceBodySchema,
  workspaceListResponseSchema,
  workspaceNameSchema,
  workspaceResponseSchema,
  WORKSPACE_ROLES,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "./workspaces.js";
