import { z } from "zod";
import { isSavable, UNSAVABLE_TEXT } from "./text.js";

// Workspace field rules. The server's request schemas and the web app's inline checks both use
// these, so they accept and reject the same names with the same messages.

/** Workspace roles, lowest to highest (ARCHITECTURE.md section 6.1). */
export const WORKSPACE_ROLES = ["viewer", "editor", "admin"] as const;

export const workspaceRoleSchema = z.enum(WORKSPACE_ROLES);

export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;

/** Trimmed, 1 to 80 characters (PROPOSAL, PRD decisions). */
export const workspaceNameSchema = z
  .string({ error: "Enter a workspace name." })
  .trim()
  .min(1, { error: "Enter a workspace name." })
  .max(80, { error: "Use a workspace name of at most 80 characters." })
  .refine(isSavable, UNSAVABLE_TEXT);

/** Body of `POST /api/workspaces` and `PATCH /api/workspaces/:id`. */
export const workspaceBodySchema = z.strictObject({ name: workspaceNameSchema });

/** A workspace as its member sees it, in API responses: the workspace and the caller's role. */
export const workspaceSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  role: workspaceRoleSchema,
});

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

/** Response of `POST /api/workspaces` and `GET` or `PATCH /api/workspaces/:id`. */
export const workspaceResponseSchema = z.object({ workspace: workspaceSummarySchema });

/** Response of `GET /api/workspaces`. */
export const workspaceListResponseSchema = z.object({
  workspaces: z.array(workspaceSummarySchema),
});

/** Body of `PATCH /api/workspaces/:id/members/:userId`: the member's new role. */
export const memberRoleBodySchema = z.strictObject({
  role: z.enum(WORKSPACE_ROLES, { error: "Choose viewer, editor, or admin." }),
});

/** A workspace member as `GET /api/workspaces/:id/members` and the members routes return it. */
export const memberSchema = z.object({
  userId: z.string(),
  email: z.string(),
  displayName: z.string(),
  role: workspaceRoleSchema,
  joinedAt: z.string(),
});

export type Member = z.infer<typeof memberSchema>;

/** Response of `GET /api/workspaces/:id/members`. */
export const memberListResponseSchema = z.object({ members: z.array(memberSchema) });

/** Response of `PATCH /api/workspaces/:id/members/:userId`. */
export const memberResponseSchema = z.object({ member: memberSchema });
