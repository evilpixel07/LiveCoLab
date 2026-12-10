import "./zod-config.js";

/** Product name shared by the server and web app. */
export const APP_NAME = "LiveCoLab";

export { displayNameSchema, emailSchema, passwordSchema } from "./auth.js";
export {
  workspaceBodySchema,
  workspaceListResponseSchema,
  workspaceNameSchema,
  workspaceResponseSchema,
  type WorkspaceRole,
  type WorkspaceSummary,
} from "./workspaces.js";
