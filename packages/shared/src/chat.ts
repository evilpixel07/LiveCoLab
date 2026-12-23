import { z } from "zod";

// The workspace chat (COL-02, ARCHITECTURE.md sections 8 to 10, PRD D7 and D57): one conversation
// per workspace, for every member. Messages are saved and cannot be edited or deleted.

/** Longest chat message, in characters, after trimming (PROPOSAL). */
export const CHAT_MESSAGE_MAX_LENGTH = 2000;
/** Messages a member may send in any 10 seconds, on all their tabs together (PROPOSAL). */
export const CHAT_RATE_LIMIT = { max: 5, windowMs: 10_000 } as const;
/** Messages per page of history, and the most one request may ask for (PROPOSAL). */
export const CHAT_PAGE = 50;
export const CHAT_PAGE_MAX = 100;

/** A message's text: trimmed, never empty, without the null character PostgreSQL cannot store. */
export const chatBodySchema = z
  .string()
  .trim()
  .min(1)
  .max(CHAT_MESSAGE_MAX_LENGTH)
  .refine((body) => !body.includes("\0"), { message: "The message has a character we can’t save" });

export const chatMessageSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  /** Its place in the workspace's chat, from 1 with no gaps, given by the server on commit. */
  seq: z.int().positive(),
  /** The sender's own ID for it, which makes sending it again safe. */
  clientMsgId: z.uuid(),
  authorId: z.uuid(),
  name: z.string(),
  body: z.string(),
  createdAt: z.iso.datetime(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

/** `GET /api/workspaces/:id/chat?before&limit`: the newest messages, or those before a `seq`. */
export const chatHistoryQuerySchema = z.strictObject({
  before: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
  limit: z.coerce.number().int().min(1).max(CHAT_PAGE_MAX).default(CHAT_PAGE),
});

/** A page of messages, oldest first. */
export const chatHistoryResponseSchema = z.object({ messages: z.array(chatMessageSchema) });

export const chatJoinPayloadSchema = z.strictObject({ workspaceId: z.uuid() });
export const chatSendPayloadSchema = z.strictObject({
  workspaceId: z.uuid(),
  clientMsgId: z.uuid(),
  body: chatBodySchema,
});
export type ChatSendPayload = z.infer<typeof chatSendPayloadSchema>;

/** Why a chat event was refused; `not_found` also covers a workspace the caller is not in. */
export type ChatErrorCode =
  "invalid" | "not_found" | "forbidden" | "rate_limited" | "unauthenticated" | "unavailable";

export type ChatAck<T> = ({ ok: true } & T) | { ok: false; code: ChatErrorCode };
/** `lastSeq` is the newest message's `seq` once joined, 0 when there is none. */
export type ChatJoinAck = ChatAck<{ lastSeq: number }>;
export type ChatSendAck = ChatAck<{ message: ChatMessage }>;

/** `chat:closed`: the person is no longer a member, and this socket gets no more messages. */
export interface ChatClosedPayload {
  workspaceId: string;
}
