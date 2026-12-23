import { chatHistoryQuerySchema } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { fieldErrors } from "../auth/routes.js";
import type { Db } from "../db.js";
import { permissionGuard, workspaceLoader } from "../permissions/guard.js";
import { listChat } from "./model.js";

/** `GET /api/workspaces/:id/chat?before&limit`: a page of the chat, for the workspace's members. */
export function chatRoutes({ db }: { db: Db }) {
  const readChat = permissionGuard(db, "chat.read", workspaceLoader(db));
  return async function chatPlugin(app: FastifyInstance): Promise<void> {
    app.get("/:id/chat", { preHandler: readChat.preHandler }, async (request, reply) => {
      const { resource } = readChat.access(request);
      const parsed = chatHistoryQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      return { messages: await listChat(db, resource.workspaceId, parsed.data) };
    });
  };
}
