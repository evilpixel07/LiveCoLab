import {
  chatJoinPayloadSchema,
  chatSendPayloadSchema,
  type ChatErrorCode,
  type ChatJoinAck,
  type ChatSendAck,
} from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import type { ActiveSession } from "../auth/session.js";
import type { Db } from "../db.js";
import type { InFlight } from "../ops/in-flight.js";
import type { OrderedDelivery } from "../ops/ordered-delivery.js";
import type { UserLimit } from "../ops/shared-limits.js";
import { replier } from "../socket/chart-room.js";
import type { RealtimeServer, RealtimeSocket } from "../socket/server.js";
import { ChatRefused, chatRoom, checkChat, sendChatMessage } from "./model.js";

export interface ChatEventDeps {
  db: Db;
  io: RealtimeServer;
  delivery: OrderedDelivery;
  log: FastifyBaseLogger;
  /** Whether the user may send another message now (`CHAT_RATE_LIMIT`). */
  allowUser: UserLimit;
  currentSession: (socket: RealtimeSocket) => Promise<ActiveSession | null>;
  endSession: (socket: RealtimeSocket) => void;
  inFlight: InFlight;
}

/**
 * At most `max` calls per user in any `windowMs`, kept in memory on this instance. A refused call
 * does not count. Users with no recent call are dropped about once a minute.
 */
export function userWindowLimit(
  { max, windowMs }: { max: number; windowMs: number },
  now: () => number = () => performance.now(),
): (userId: string) => boolean {
  const sent = new Map<string, number[]>();
  let lastSweep = now();
  return (userId) => {
    const time = now();
    if (time - lastSweep >= 60_000) {
      for (const [id, times] of sent) {
        if (time - (times.at(-1) ?? 0) >= windowMs) sent.delete(id);
      }
      lastSweep = time;
    }
    const recent = (sent.get(userId) ?? []).filter((at) => time - at < windowMs);
    const allowed = recent.length < max;
    if (allowed) recent.push(time);
    sent.set(userId, recent);
    return allowed;
  };
}

/** `chat:join` and `chat:send` (ARCHITECTURE.md section 10). Each re-checks the session. */
export function registerChatHandlers(socket: RealtimeSocket, deps: ChatEventDeps): void {
  const { db, log, allowUser, currentSession, endSession, inFlight } = deps;

  async function sessionUser(): Promise<string> {
    const session = await currentSession(socket);
    if (session !== null) return session.user.id;
    endSession(socket);
    throw new ChatRefused("unauthenticated");
  }

  function refusal(err: unknown, event: string): { ok: false; code: ChatErrorCode } {
    if (err instanceof ChatRefused) return { ok: false, code: err.code };
    log.error({ err, event }, "chat event failed");
    return { ok: false, code: "unavailable" };
  }

  socket.on("chat:join", (payload, ack) => {
    const reply = replier<ChatJoinAck>(ack);
    const parsed = chatJoinPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      reply({ ok: false, code: "invalid" });
      return;
    }
    const { workspaceId } = parsed.data;
    const room = chatRoom(workspaceId);
    const join = async (): Promise<ChatJoinAck> => {
      const userId = await sessionUser();
      await checkChat(db, userId, "chat.read", workspaceId);
      await socket.join(room);
      // Again, now in the room: a removal committed since is seen here, and a later one finds the
      // socket in the room when live revocation runs. `lastSeq` is read after joining, so every
      // message is either counted in it or delivered to the room.
      await checkChat(db, userId, "chat.read", workspaceId);
      const workspace = await db.workspace.findUnique({
        where: { id: workspaceId },
        select: { chatSeq: true },
      });
      if (workspace === null || !socket.rooms.has(room)) throw new ChatRefused("not_found");
      return { ok: true, lastSeq: workspace.chatSeq };
    };
    join().then(reply, async (err: unknown) => {
      await socket.leave(room);
      reply(refusal(err, "chat:join"));
    });
  });

  // One at a time per socket, so a person's messages are saved in the order they sent them.
  let previous: Promise<void> = Promise.resolve();
  socket.on("chat:send", (payload, ack) => {
    const reply = replier<ChatSendAck>(ack);
    const allowed = allowUser(socket.data.userId);
    const parsed = chatSendPayloadSchema.safeParse(payload);
    previous = previous
      .then(async (): Promise<ChatSendAck> => {
        if (!(await allowed)) return { ok: false, code: "rate_limited" };
        if (!parsed.success) return { ok: false, code: "invalid" };
        const message = await sendChatMessage(deps, await sessionUser(), parsed.data);
        return { ok: true, message };
      })
      .then(
        (answer) => reply(answer),
        (err: unknown) => reply(refusal(err, "chat:send")),
      );
    // A shutdown waits for it, so a message received before the shutdown is saved and acked.
    inFlight.track(previous);
  });
}
