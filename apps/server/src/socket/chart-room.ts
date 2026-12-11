import {
  chartJoinPayloadSchema,
  chartLeavePayloadSchema,
  type ChartJoinAck,
  type ChartLeaveAck,
} from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import type { ActiveSession } from "../auth/session.js";
import { loadChartResource } from "../charts/access.js";
import { readChartSnapshot } from "../charts/snapshot.js";
import type { Db } from "../db.js";
import { authorize } from "../permissions/guard.js";
import type { RealtimeSocket } from "./server.js";

export interface ChartRoomDeps {
  db: Db;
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
function replier<T>(ack: unknown): (response: T) => void {
  if (typeof ack !== "function") return () => undefined;
  return (response) => {
    (ack as (response: T) => void)(response);
  };
}

/** Takes the socket out of a chart's room and forgets its level there. */
async function leaveChart(socket: RealtimeSocket, chartId: string): Promise<void> {
  // Chart IDs are validated UUIDs, so they are safe object keys.
  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
  delete socket.data.charts[chartId];
  await socket.leave(chartRoom(chartId));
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
 * Not here yet: `sinceRevision` and `chart:replay` (reconnect), `op:submit`, and pushing
 * `access:changed` when access changes while a socket is in the room (live revocation).
 */
export function registerChartRoomHandlers(socket: RealtimeSocket, deps: ChartRoomDeps): void {
  const { db, log, currentSession, endSession } = deps;

  socket.on("chart:join", (payload, ack) => {
    const reply = replier<ChartJoinAck>(ack);
    const parsed = chartJoinPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      reply(INVALID);
      return;
    }
    const { chartId } = parsed.data;
    const join = async (): Promise<ChartJoinAck> => {
      const session = await currentSession(socket);
      if (session === null) return UNAUTHENTICATED;
      const userId = session.user.id;
      const resource = await loadChartResource(db, chartId, userId);
      const access = resource === null ? null : await authorize(db, userId, "chart.view", resource);
      if (resource === null || access === null || !access.ok) {
        await leaveChart(socket, chartId);
        return NOT_FOUND;
      }
      await socket.join(chartRoom(chartId));
      const snapshot = await readChartSnapshot(db, resource, access.membership);
      if (snapshot === null) {
        await leaveChart(socket, chartId);
        return NOT_FOUND;
      }
      socket.data.charts[chartId] = snapshot.level;
      socket.emit("chart:snapshot", { chartId, ...snapshot });
      return { ok: true, chartId, level: snapshot.level };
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
