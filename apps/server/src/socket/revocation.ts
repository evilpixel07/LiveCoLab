import type { ChartLevel } from "@livecolab/shared";
import { SESSION_IDLE_TTL_MS } from "../auth/session.js";
import { ChatRefused, chatRoom, chatWorkspaces, checkChat } from "../chat/model.js";
import type { Db } from "../db.js";
import { endViewers, shareRoom, viewNamespace } from "../share/live.js";
import { activeShareLink } from "../share/model.js";
import { announcePresenceHere, chartRoom, chartViewAccess, leaveChart } from "./chart-room.js";
import { tellOthers } from "./cluster.js";
import { sessionRoom, userRoom, type RealtimeServer, type RealtimeSocket } from "./server.js";

/**
 * How often connected sockets' sessions are checked for expiry or revocation (PROPOSAL, PRD
 * decision D21). A session that ends without a logout (7-day idle or 30-day absolute expiry)
 * cuts its sockets off within this interval.
 */
export const SESSION_SWEEP_INTERVAL_MS = 30 * 1000;

/** Whose access changed: one user, every member of one workspace, or everyone on one chart. */
export type AccessScope =
  { userId: string } | { workspaceId: string } | { chartId: string } | { everyone: true };

/** Live cut-off of connected sockets (ARCHITECTURE.md section 6.4). */
export interface Revocation {
  /**
   * Tells every socket bound to the session `session:revoked` and disconnects it. Call only
   * after the change that ended the session has committed.
   */
  endSession(sessionId: string): void;
  /**
   * Re-evaluates, with `can()` against stored records, each affected socket's level on each
   * chart it joined. A socket that lost view leaves the chart's room and gets `access:changed`
   * `none`; a socket whose level changed otherwise (edit to view, for example) gets
   * `access:changed` with the new level and stays subscribed. Call after every committed change
   * that can lower access: role change, member removal, restricted flag, and overrides. Viewers
   * of a members link who lost view are cut off the same way. Resolves when this instance is
   * done; the others do the same as soon as they are told.
   */
  recomputeChartAccess(scope: AccessScope): Promise<void>;
  /** `recomputeChartAccess` for this instance's sockets only. */
  recomputeHere(scope: AccessScope): Promise<void>;
  /**
   * Re-checks the user's sockets in each workspace chat they joined: one that may no longer read
   * it leaves the room and gets `chat:closed`. Call after a committed member removal.
   */
  recheckChat(userId: string): Promise<void>;
  /** `recheckChat` for this instance's sockets only. */
  recheckChatHere(userId: string): Promise<void>;
  /** Re-checks charts, chats, and presence of every socket here. Runs on a timer in a cluster. */
  recheckEveryone(): Promise<void>;
  /** Ends the sessions of connected sockets that were revoked or expired. Runs on a timer. */
  sweepEndedSessions(now?: Date): Promise<void>;
  /**
   * Tells everyone viewing through the share link or embed that it is gone, and disconnects them.
   * Call only after the revocation has committed.
   */
  endShareLink(shareLinkId: string): void;
  /**
   * Ends the links with viewers that were revoked or are gone, in case this instance was not told.
   * Runs on a timer. Viewers of a link that expires are cut off at that moment (`share/live.ts`).
   */
  sweepEndedShareLinks(now?: Date): Promise<void>;
}

/**
 * This instance's sockets. Each instance looks after its own and tells the others to do the same
 * (`socket/cluster.ts`).
 */
function localSockets(io: RealtimeServer): RealtimeSocket[] {
  return [...io.of("/").sockets.values()];
}

/** This instance's viewers of share links and embeds. */
function linkViewers(io: RealtimeServer) {
  return [...viewNamespace(io).sockets.values()];
}

/** The connected sockets in scope, with the joined charts to re-check for each. */
async function affectedSockets(
  io: RealtimeServer,
  db: Db,
  scope: AccessScope,
): Promise<{ socket: RealtimeSocket; chartIds: string[] }[]> {
  const sockets = localSockets(io);
  if ("chartId" in scope) {
    const room = chartRoom(scope.chartId);
    return sockets
      .filter((socket) => socket.rooms.has(room))
      .map((socket) => ({ socket, chartIds: [scope.chartId] }));
  }
  if ("userId" in scope) {
    const room = userRoom(scope.userId);
    return sockets
      .filter((socket) => socket.rooms.has(room))
      .map((socket) => ({ socket, chartIds: Object.keys(socket.data.charts) }));
  }
  if ("everyone" in scope) {
    return sockets.map((socket) => ({ socket, chartIds: Object.keys(socket.data.charts) }));
  }
  const joined = [...new Set(sockets.flatMap((socket) => Object.keys(socket.data.charts)))];
  if (joined.length === 0) return [];
  const inWorkspace = await db.chart.findMany({
    where: { id: { in: joined }, workspaceId: scope.workspaceId },
    select: { id: true },
  });
  const ids = new Set(inWorkspace.map((chart) => chart.id));
  return sockets.map((socket) => ({
    socket,
    chartIds: Object.keys(socket.data.charts).filter((id) => ids.has(id)),
  }));
}

export function createRevocation({ io, db }: { io: RealtimeServer; db: Db }): Revocation {
  function endSession(sessionId: string): void {
    const room = sessionRoom(sessionId);
    // Both act synchronously on this instance's sockets, so the event is queued before the close.
    io.to(room).emit("session:revoked", {});
    io.in(room).disconnectSockets(true);
    endViewers(io, room, "unauthenticated");
  }

  function recomputeChartAccess(scope: AccessScope): Promise<void> {
    tellOthers(io, "access:recompute", scope);
    return recomputeHere(scope);
  }

  async function recomputeHere(scope: AccessScope): Promise<void> {
    const targets = await affectedSockets(io, db, scope);
    // One lookup per user and chart, however many of that user's sockets joined it.
    const levels = new Map<string, Promise<ChartLevel>>();
    const levelFor = (userId: string, chartId: string): Promise<ChartLevel> => {
      const key = `${userId}:${chartId}`;
      let level = levels.get(key);
      if (level === undefined) {
        level = chartViewAccess(db, chartId, userId).then((access) => access?.level ?? "none");
        levels.set(key, level);
      }
      return level;
    };
    await Promise.all(
      targets.flatMap(({ socket, chartIds }) =>
        chartIds.map(async (chartId) => {
          const level = await levelFor(socket.data.userId, chartId);
          // The socket may have left the chart or disconnected while the level was looked up.
          if (!socket.connected || !Object.hasOwn(socket.data.charts, chartId)) return;
          if (level === "none") {
            // Leave first, so no room broadcast reaches the socket after it is told.
            await leaveChart(socket, chartId);
            socket.emit("access:changed", { chartId, level });
            return;
          }
          if (socket.data.charts[chartId] === level) return;
          socket.data.charts[chartId] = level;
          socket.emit("access:changed", { chartId, level });
        }),
      ),
    );
    await Promise.all(
      linkViewers(io).map(async ({ id, data: { userId, chartId } }) => {
        if (userId === null) return;
        if ("userId" in scope && scope.userId !== userId) return;
        if ("chartId" in scope && scope.chartId !== chartId) return;
        // The socket's own room is its ID.
        if ((await levelFor(userId, chartId)) === "none") endViewers(io, id, "forbidden");
      }),
    );
  }

  function recheckChat(userId: string): Promise<void> {
    tellOthers(io, "chat:recheck", userId);
    return recheckChatHere(userId);
  }

  async function recheckEveryone(): Promise<void> {
    await recomputeHere({ everyone: true });
    const sockets = localSockets(io);
    for (const userId of new Set(sockets.map((socket) => socket.data.userId))) {
      await recheckChatHere(userId);
    }
    for (const chartId of new Set(sockets.flatMap((socket) => Object.keys(socket.data.charts)))) {
      announcePresenceHere(io.of("/"), chartId);
    }
  }

  async function recheckChatHere(userId: string): Promise<void> {
    const sockets = localSockets(io).filter((socket) => socket.rooms.has(userRoom(userId)));
    const joined = new Set(sockets.flatMap((socket) => chatWorkspaces(socket.rooms)));
    await Promise.all(
      [...joined].map(async (workspaceId) => {
        const allowed = await checkChat(db, userId, "chat.read", workspaceId).then(
          () => true,
          (err: unknown) => {
            if (err instanceof ChatRefused) return false;
            throw err;
          },
        );
        if (allowed) return;
        for (const socket of sockets) {
          if (!socket.rooms.has(chatRoom(workspaceId))) continue;
          // Leave first, so no message reaches the socket after it is told.
          await socket.leave(chatRoom(workspaceId));
          socket.emit("chat:closed", { workspaceId });
        }
      }),
    );
  }

  async function sweepEndedSessions(now = new Date()): Promise<void> {
    const sessionIds = [
      ...new Set([
        ...localSockets(io).map((socket) => socket.data.sessionId),
        ...linkViewers(io).flatMap(({ data }) => data.sessionId ?? []),
      ]),
    ];
    if (sessionIds.length === 0) return;
    // The same rules as `findActiveSession`; a session row that no longer exists has ended too.
    const active = await db.session.findMany({
      where: {
        id: { in: sessionIds },
        revokedAt: null,
        expiresAt: { gt: now },
        lastSeenAt: { gt: new Date(now.getTime() - SESSION_IDLE_TTL_MS) },
      },
      select: { id: true },
    });
    const stillActive = new Set(active.map((session) => session.id));
    for (const sessionId of sessionIds) {
      if (!stillActive.has(sessionId)) endSession(sessionId);
    }
  }

  function endShareLink(shareLinkId: string): void {
    endViewers(io, shareRoom(shareLinkId), "gone");
  }

  async function sweepEndedShareLinks(now = new Date()): Promise<void> {
    const viewed = [...new Set(linkViewers(io).map((socket) => socket.data.linkId))];
    if (viewed.length === 0) return;
    const active = await db.shareLink.findMany({
      where: { id: { in: viewed }, ...activeShareLink(now) },
      select: { id: true },
    });
    const stillActive = new Set(active.map((link) => link.id));
    for (const id of viewed) if (!stillActive.has(id)) endShareLink(id);
  }

  return {
    endSession,
    recomputeChartAccess,
    recomputeHere,
    recheckChat,
    recheckChatHere,
    recheckEveryone,
    sweepEndedSessions,
    endShareLink,
    sweepEndedShareLinks,
  };
}
