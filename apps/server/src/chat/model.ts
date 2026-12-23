import type { ChatErrorCode, ChatMessage, PermissionAction } from "@livecolab/shared";
import type { Db, DbClient } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot, OrderedDelivery } from "../ops/ordered-delivery.js";
import { authorize } from "../permissions/guard.js";
import type { RealtimeServer } from "../socket/server.js";

// The workspace chat (COL-02, PRD D7 and D57). A message is checked with `can()` against the
// stored workspace inside its transaction, numbered under the workspace's row lock, and sent to
// the workspace's chat room after commit, in number order.

/** The room of the sockets that joined a workspace's chat; only members' sockets are in it. */
const CHAT_ROOM_PREFIX = "chat:";
export function chatRoom(workspaceId: string): string {
  return `${CHAT_ROOM_PREFIX}${workspaceId}`;
}

/** The workspaces whose chat rooms are among `rooms`. */
export function chatWorkspaces(rooms: Iterable<string>): string[] {
  return [...rooms]
    .filter((room) => room.startsWith(CHAT_ROOM_PREFIX))
    .map((room) => room.slice(CHAT_ROOM_PREFIX.length));
}

/** A refusal, as the socket ack's code. */
export class ChatRefused extends Error {
  constructor(readonly code: ChatErrorCode) {
    super(code);
  }
}

const messageSelect = {
  id: true,
  workspaceId: true,
  seq: true,
  clientMsgId: true,
  authorId: true,
  body: true,
  createdAt: true,
  author: { select: { displayName: true } },
} satisfies Prisma.ChatMessageSelect;

function messageOf({
  author,
  createdAt,
  ...stored
}: Prisma.ChatMessageGetPayload<{ select: typeof messageSelect }>): ChatMessage {
  return { ...stored, name: author.displayName, createdAt: createdAt.toISOString() };
}

/**
 * Refuses unless the user's stored membership allows the action in the workspace. Someone who is
 * not a member gets `not_found`, as for a workspace that does not exist.
 */
export async function checkChat(
  db: DbClient,
  userId: string,
  action: PermissionAction,
  workspaceId: string,
): Promise<void> {
  const access = await authorize(db, userId, action, { kind: "workspace", workspaceId });
  if (!access.ok) throw new ChatRefused(access.reason === "forbidden" ? "forbidden" : "not_found");
}

/** The newest `limit` messages, or the newest before `before`, oldest first. */
export async function listChat(
  db: DbClient,
  workspaceId: string,
  { before, limit }: { before?: number | undefined; limit: number },
): Promise<ChatMessage[]> {
  const stored = await db.chatMessage.findMany({
    where: { workspaceId, ...(before !== undefined && { seq: { lt: before } }) },
    orderBy: { seq: "desc" },
    take: limit,
    select: messageSelect,
  });
  return stored.reverse().map(messageOf);
}

/**
 * Saves a message and sends it to the workspace's chat room after commit. The same `clientMsgId`
 * from the same author again returns the message already saved and sends nothing.
 */
export async function sendChatMessage(
  { db, io, delivery }: { db: Db; io: RealtimeServer; delivery: OrderedDelivery },
  userId: string,
  { workspaceId, clientMsgId, body }: { workspaceId: string; clientMsgId: string; body: string },
): Promise<ChatMessage> {
  const key = chatRoom(workspaceId);
  const held: { slot?: DeliverySlot; ended?: boolean } = {};
  let done: { message: ChatMessage; created: boolean };
  try {
    done = await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ chat_seq: number }[]>`
        SELECT chat_seq FROM workspaces WHERE id = ${workspaceId}::uuid FOR NO KEY UPDATE`;
      if (locked === undefined) throw new ChatRefused("not_found");
      // A transaction that already ended must not take a place in the delivery order.
      if (held.ended === true) throw new ChatRefused("unavailable");
      held.slot = delivery.reserve(key);
      await checkChat(tx, userId, "chat.send", workspaceId);
      const saved = await tx.chatMessage.findUnique({
        where: {
          workspaceId_authorId_clientMsgId: { workspaceId, authorId: userId, clientMsgId },
        },
        select: messageSelect,
      });
      if (saved !== null) return { message: messageOf(saved), created: false };
      const seq = locked.chat_seq + 1;
      await tx.workspace.update({ where: { id: workspaceId }, data: { chatSeq: seq } });
      const created = await tx.chatMessage.create({
        data: { workspaceId, seq, clientMsgId, authorId: userId, body },
        select: messageSelect,
      });
      return { message: messageOf(created), created: true };
    });
  } catch (err) {
    held.ended = true;
    if (held.slot !== undefined) delivery.settle(key, held.slot, null);
    throw err;
  }
  const { slot } = held;
  if (slot !== undefined) {
    await new Promise<void>((sent) => {
      delivery.settle(key, slot, () => {
        if (done.created) io.to(key).emit("chat:message", done.message);
        sent();
      });
    });
  }
  return done.message;
}
