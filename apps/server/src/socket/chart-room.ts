import {
  chartJoinPayloadSchema,
  chartLeavePayloadSchema,
  effectiveChartLevel,
  presenceColor,
  type ChartJoinAck,
  type ChartLeaveAck,
  type ChartLevel,
  type ChartResource,
  type Membership,
  type PresenceUser,
} from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import type { ActiveSession } from "../auth/session.js";
import { loadChartResource } from "../charts/access.js";
import { SOCKET_EVENT_ACCESS } from "./events.js";
import { readChartSnapshot } from "../charts/snapshot.js";
import type { OutputCache } from "../datasets/output.js";
import type { Db } from "../db.js";
import { authorize } from "../permissions/guard.js";
import { readChartReplay } from "./replay.js";
import type { RealtimeSocket, SocketData } from "./server.js";
import { tellOthers } from "./cluster.js";

export interface ChartRoomDeps {
  db: Db;
  /** Pipeline outputs the snapshots reuse (`app.outputCache`). */
  outputCache: OutputCache;
  /** How many operations per scope a rejoin may replay (`OP_RETENTION`, PRD decision D3). */
  opRetention: number;
  log: FastifyBaseLogger;
  currentSession: (socket: RealtimeSocket) => Promise<ActiveSession | null>;
  endSession: (socket: RealtimeSocket) => void;
}

/** The room every socket viewing a chart is in. */
export function chartRoom(chartId: string): string {
  return `chart:${chartId}`;
}

const INVALID = { ok: false, code: "invalid" } as const;
const NOT_FOUND = { ok: false, code: "not_found" } as const;
const UNAUTHENTICATED = { ok: false, code: "unauthenticated" } as const;
const UNAVAILABLE = { ok: false, code: "unavailable" } as const;

/** The client's acknowledgement callback, or a no-op when it sent none. */
export function replier<T>(ack: unknown): (response: T) => void {
  if (typeof ack !== "function") return () => undefined;
  return (response) => {
    (ack as (response: T) => void)(response);
  };
}

/** What `userId` may do on a chart they can view, judged against stored records. */
export interface ChartViewAccess {
  resource: ChartResource;
  membership: Membership;
  level: Exclude<ChartLevel, "none">;
}

/**
 * The user's current access to a chart: the stored chart and its workspace, checked for
 * `chart.view` with `can()` against the user's stored membership. Null for an unknown chart, a
 * non-member, and a member without view access. `chart:join` and live revocation both use it.
 */
export async function chartViewAccess(
  db: Db,
  chartId: string,
  userId: string,
): Promise<ChartViewAccess | null> {
  const resource = await loadChartResource(db, chartId, userId);
  if (resource === null) return null;
  const access = await authorize(db, userId, SOCKET_EVENT_ACCESS["chart:join"], resource);
  if (!access.ok) return null;
  const level = effectiveChartLevel(access.membership, resource, resource.override);
  // `chart.view` passed, so the level is at least view.
  if (level === "none") return null;
  return { resource, membership: access.membership, level };
}

/**
 * Takes the socket out of a chart's room and forgets its level there. When it had joined, the
 * chart's other viewers get the new `presence:state`.
 */
export async function leaveChart(socket: RealtimeSocket, chartId: string): Promise<void> {
  const joined = Object.hasOwn(socket.data.charts, chartId);
  // Chart IDs are validated UUIDs, so they are safe object keys.
  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
  delete socket.data.charts[chartId];
  await socket.leave(chartRoom(chartId));
  if (joined) announcePresence(socket.nsp, chartId);
}

/**
 * Who is on a chart (COL-01): every socket in its room that joined it, each person once, in
 * name order. Nothing about presence is saved.
 */
export function presenceUsers(
  sockets: readonly Pick<SocketData, "userId" | "name" | "charts">[],
  chartId: string,
): PresenceUser[] {
  const users = new Map<string, PresenceUser>();
  for (const { userId, name, charts } of sockets) {
    if (!Object.hasOwn(charts, chartId) || users.has(userId)) continue;
    users.set(userId, { userId, name, color: presenceColor(userId) });
  }
  return [...users.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId),
  );
}

/** Each namespace's pending `presence:state` sends, by chart, so they go out in order. */
const presenceSends = new WeakMap<RealtimeSocket["nsp"], Map<string, Promise<void>>>();

/**
 * Sends a chart's room its current `presence:state` after someone joined or left. The list is
 * read from the room through the adapter (`fetchSockets`), so it covers every instance. Each
 * instance reads it after it was told of the change and sends it to its own sockets, so two people
 * joining on two instances at once cannot leave an older list as the last one sent. On an instance
 * one chart's sends run one after another, so a later list is never overtaken by an earlier one.
 * Presence is best effort: a failed send is dropped, and the next join or leave sends it all.
 */
export function announcePresence(nsp: RealtimeSocket["nsp"], chartId: string): void {
  tellOthers(nsp.server, "presence:changed", chartId);
  announcePresenceHere(nsp, chartId);
}

/** `announcePresence` for this instance's sockets only. */
export function announcePresenceHere(nsp: RealtimeSocket["nsp"], chartId: string): void {
  const room = chartRoom(chartId);
  if (!nsp.adapter.rooms.has(room)) return;
  let byChart = presenceSends.get(nsp);
  if (byChart === undefined) {
    byChart = new Map();
    presenceSends.set(nsp, byChart);
  }
  const send = (byChart.get(chartId) ?? Promise.resolve())
    .then(async () => {
      const sockets = await nsp.in(room).fetchSockets();
      const users = presenceUsers(
        sockets.map((member) => member.data),
        chartId,
      );
      nsp.local.to(room).emit("presence:state", { chartId, users });
    })
    .catch(() => undefined);
  byChart.set(chartId, send);
  void send.then(() => {
    if (byChart.get(chartId) === send) byChart.delete(chartId);
  });
}

/**
 * `chart:join` and `chart:leave` (ARCHITECTURE.md sections 6.3 and 10).
 *
 * `chart:join {chartId}` re-checks the session, loads the stored chart and its workspace, and
 * checks `chart.view` with `can()` against the caller's stored membership. An unknown chart, a
 * non-member, and a member without view access all get the same `not_found` ack, so the answer
 * does not reveal whether the chart exists; a socket that was in the room leaves it. On success
 * the socket joins `chart:<id>`, its level is recorded, and it receives `chart:snapshot` (the
 * data `GET /api/charts/:id` returns, plus `chartId`) before the ack.
 *
 * The socket joins the room before the snapshot is read, so an operation committed after that
 * read is still delivered. Operations can therefore arrive before the snapshot; a client applies
 * those with a revision above the snapshot's and ignores the rest.
 *
 * Access is checked again after the socket joins the room. An access change committed after the
 * first check is then either seen by the second check or, when it commits later, finds the
 * socket in the room when `recomputeChartAccess` runs, so a join cannot keep a level that a
 * committed change removed.
 *
 * A rejoin after a reconnect or a missed operation sends `sinceRevision` and
 * `sinceDatasetRevision`, the client's last confirmed revisions. When the server still retains
 * every operation after both (`readChartReplay`), the socket gets `chart:replay` with exactly
 * those operations instead of the snapshot; otherwise it gets the snapshot. Either one is sent
 * before the ack, and access is checked the same way as for a first join.
 *
 * `op:submit` is in `ops/pipeline.ts`.
 */
export function registerChartRoomHandlers(socket: RealtimeSocket, deps: ChartRoomDeps): void {
  const { db, outputCache, log, opRetention, currentSession, endSession } = deps;

  socket.on("chart:join", (payload, ack) => {
    const reply = replier<ChartJoinAck>(ack);
    const parsed = chartJoinPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      reply(INVALID);
      return;
    }
    const { chartId, sinceRevision, sinceDatasetRevision } = parsed.data;
    const since =
      sinceRevision === undefined || sinceDatasetRevision === undefined
        ? null
        : { revision: sinceRevision, datasetRevision: sinceDatasetRevision };
    const join = async (): Promise<ChartJoinAck> => {
      const session = await currentSession(socket);
      if (session === null) return UNAUTHENTICATED;
      const userId = session.user.id;
      socket.data.name = session.user.displayName;
      const access = await chartViewAccess(db, chartId, userId);
      if (access === null) {
        await leaveChart(socket, chartId);
        return NOT_FOUND;
      }
      await socket.join(chartRoom(chartId));
      socket.data.charts[chartId] = access.level;
      const replay = since === null ? null : await readChartReplay(db, chartId, since, opRetention);
      const snapshot =
        replay === null
          ? await readChartSnapshot(db, outputCache, access.resource, access.membership)
          : null;
      const found = replay !== null || snapshot !== null;
      const current = found ? await chartViewAccess(db, chartId, userId) : null;
      // Not in the room any more: live revocation evicted the socket while this join ran.
      if (current === null || !socket.rooms.has(chartRoom(chartId))) {
        await leaveChart(socket, chartId);
        return NOT_FOUND;
      }
      socket.data.charts[chartId] = current.level;
      if (replay !== null) socket.emit("chart:replay", { chartId, ...replay });
      else if (snapshot !== null) {
        socket.emit("chart:snapshot", { chartId, ...snapshot, level: current.level });
      }
      announcePresence(socket.nsp, chartId);
      return { ok: true, chartId, level: current.level };
    };
    join().then(
      (response) => {
        reply(response);
        if (response === UNAUTHENTICATED) endSession(socket);
      },
      (err: unknown) => {
        log.error({ err, chartId }, "chart:join failed");
        reply(UNAVAILABLE);
      },
    );
  });

  socket.on("chart:leave", (payload, ack) => {
    const reply = replier<ChartLeaveAck>(ack);
    const parsed = chartLeavePayloadSchema.safeParse(payload);
    if (!parsed.success) {
      reply(INVALID);
      return;
    }
    const { chartId } = parsed.data;
    if (!Object.hasOwn(socket.data.charts, chartId)) {
      reply({ ok: false, code: "not_joined" });
      return;
    }
    leaveChart(socket, chartId).then(
      () => reply({ ok: true }),
      (err: unknown) => {
        log.error({ err, chartId }, "chart:leave failed");
        reply(UNAVAILABLE);
      },
    );
  });
}
