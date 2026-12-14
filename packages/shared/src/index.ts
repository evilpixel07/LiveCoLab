import "./zod-config.js";

/** Product name shared by the server and web app. */
export const APP_NAME = "LiveCoLab";

export { displayNameSchema, emailSchema, passwordSchema } from "./auth.js";
export {
  CHART_OVERRIDE_LEVELS,
  MAX_CHART_OVERRIDES,
  chartAccessBodySchema,
  chartAccessResponseSchema,
  chartOverrideSchema,
  type ChartAccessBody,
  type ChartAccessResponse,
} from "./chartAccess.js";
export {
  AGGREGATES,
  CHART_CONFIG_SCHEMAS,
  COLOR_SCHEMES,
  HEATMAP_SCALES,
  MAX_Y_COLUMNS,
  axisLabelSchema,
  isValidChartConfig,
  switchChartType,
  type SetFieldPath,
} from "./chartConfig.js";
export {
  CELL_TEXT_MAX_LENGTH,
  MAX_DATASET_ROWS,
  CHART_TYPES,
  DEFAULT_CHART_TITLES,
  SAMPLE_CHANNEL_DATA,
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
  OP_MAX_PAYLOAD_BYTES,
  OP_RATE_LIMIT,
  opSubmitPayloadSchema,
  type CellValue,
  type OpAppliedPayload,
  type OpRejectedPayload,
  type OpRejectionCode,
  type OpSubmitAck,
  type OpSubmitPayload,
} from "./operations.js";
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
  chartReplayPayloadSchema,
  chartSnapshotPayloadSchema,
  datasetColumnSchema,
  replayedOpSchema,
  type AccessChangedPayload,
  type ChartJoinAck,
  type ChartJoinPayload,
  type ChartLeaveAck,
  type ChartReplayPayload,
  type ChartRoomErrorCode,
  type ChartSnapshotPayload,
  type DatasetColumn,
  type ReplayedOp,
} from "./realtime.js";
export {
  memberListResponseSchema,
  memberResponseSchema,
  memberRoleBodySchema,
  memberSchema,
  type Member,
  workspaceBodySchema,
  workspaceListResponseSchema,
  workspaceNameSchema,
  workspaceResponseSchema,
  WORKSPACE_ROLES,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "./workspaces.js";
