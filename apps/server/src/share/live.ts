import type { SharedChart, ShareEndReason } from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import type { Namespace } from "socket.io";
import { z } from "zod";
import type { RateLimit } from "../auth/routes.js";
import type { ActiveSession } from "../auth/session.js";
import type { OutputCache } from "../datasets/output.js";
import type { Db } from "../db.js";
import { userTokenBuckets } from "../ops/pipeline.js";
import { chartRoom } from "../socket/chart-room.js";
import { tellOthers } from "../socket/cluster.js";
import { sessionRoom, type RealtimeServer, type RealtimeSocket } from "../socket/server.js";
import { openShareLink, readSharedChart, viewVersion } from "./view.js";

// Live viewers of share links and embeds (ARCHITECTURE.md sections 6.3 and 10, PRD D62). They
// connect to their own namespace with a link's token and only ever receive. An operation names
// cells a viewer may not see, so viewers never get operations: after each change they get the
// chart again, cut down the same way as when they opened it.

const VIEW_NAMESPACE = "/view";

export interface ViewServerEvents {
  "view:chart": (chart: SharedChart) => void;
  /** The last event before the server disconnects the viewer. */
  "view:ended": (payload: { reason: ShareEndReason }) => void;
  "server:shutdown": (payload: Record<string, never>) => void;
}

interface ViewData {
  linkId: string;
  chartId: string;
  /** The member and session of a members link; null for a public one. */
  userId: string | null;
  sessionId: string | null;
}

/** The namespace of viewers. It handles no client event. */
export function viewNamespace(io: RealtimeServer) {
  return io.of(VIEW_NAMESPACE) as unknown as Namespace<
    Record<string, never>,
    ViewServerEvents,
    object,
    ViewData
  >;
}

/** Everyone viewing through one share link or embed. */
export function shareRoom(shareLinkId: string): string {
  return `share:${shareLinkId}`;
}

/** Tells the viewers in a room why it is over for them, then disconnects them. */
export function endViewers(io: RealtimeServer, room: string, reason: ShareEndReason): void {
  const viewers = viewNamespace(io).in(room);
  viewers.emit("view:ended", { reason });
  viewers.disconnectSockets(true);
}

/**
 * Viewers get a changed chart at once, then at most every half second, and less often the larger
 * it is: 1 ms more for every 50 cells sent (PROPOSAL, PRD D62).
 */
export const VIEW_UPDATE_GAP_MS = 500;
const CELLS_PER_GAP_MS = 50;
/** After a failed read, the chart is read again this much later. */
const VIEW_RETRY_MS = 5000;

const handshakeSchema = z.object({
  token: z.string().max(100),
  /** The version the viewer already shows; it is not sent again. */
  version: z.string().max(50).optional(),
});

const changeListeners = new WeakMap<RealtimeServer, (chartId: string) => void>();

/** Sends the charts of these rooms to their link viewers again. Call after commit. */
export function viewersChanged(io: RealtimeServer, rooms: readonly string[]): void {
  tellOthers(io, "viewers:changed", [...rooms]);
  viewersChangedHere(io, rooms);
}

/** `viewersChanged` for this instance's viewers only. */
export function viewersChangedHere(io: RealtimeServer, rooms: readonly string[]): void {
  const { rooms: viewed } = viewNamespace(io).adapter;
  for (const room of rooms) {
    if (viewed.has(room)) changeListeners.get(io)?.(room.slice(chartRoom("").length));
  }
}

export interface ViewerDeps {
  io: RealtimeServer;
  db: Db;
  outputCache: OutputCache;
  log: FastifyBaseLogger;
  rateLimit: RateLimit;
  /** The client's address, as `request.ip` gives it for HTTP requests. */
  clientIp: (socket: { handshake: RealtimeSocket["handshake"] }) => string;
  currentSession: (socket: {
    handshake: RealtimeSocket["handshake"];
  }) => Promise<ActiveSession | null>;
}

export function attachViewers(deps: ViewerDeps): { close: () => Promise<void> } {
  const { io, db, outputCache, log, rateLimit, clientIp, currentSession } = deps;
  const viewers = viewNamespace(io);
  const allow = userTokenBuckets({
    burst: rateLimit.max,
    perSecond: rateLimit.max / (rateLimit.timeWindowMs / 1000),
  });
  let closed = false;

  // Each chart's reads run one after another, so a viewer never gets an older state last.
  const reads = new Map<string, Promise<void>>();
  function inOrder(chartId: string, read: () => Promise<void>): Promise<void> {
    const next = (reads.get(chartId) ?? Promise.resolve()).then(() =>
      closed ? undefined : read(),
    );
    const settled = next.catch(() => undefined);
    reads.set(chartId, settled);
    void settled.then(() => {
      if (reads.get(chartId) === settled) reads.delete(chartId);
    });
    return next;
  }

  /** The chart for its viewers, or null when it is gone. */
  async function read(chartId: string): Promise<SharedChart | null> {
    const chart = await db.chart.findUnique({
      where: { id: chartId },
      select: { workspaceId: true, restricted: true },
    });
    if (chart === null) return null;
    return readSharedChart(db, outputCache, { kind: "chart", chartId, override: null, ...chart });
  }

  const updates = new Map<string, { changed: boolean; timer?: NodeJS.Timeout }>();
  /** Sends the chart to its viewers now, then again after a pause if it changed meanwhile. */
  function send(chartId: string, update: { changed: boolean; timer?: NodeJS.Timeout }): void {
    update.changed = false;
    inOrder(chartId, async () => {
      const chart = await read(chartId);
      if (chart !== null) viewers.local.to(chartRoom(chartId)).emit("view:chart", chart);
      return pause((chart?.rows.length ?? 0) * (chart?.columns.length ?? 0));
    }).catch((err: unknown) => {
      log.error({ err, chartId }, "sending a chart to its viewers failed");
      update.changed = true;
      pause(VIEW_RETRY_MS * CELLS_PER_GAP_MS);
    });
    function pause(cells: number): void {
      if (closed) return;
      update.timer = setTimeout(
        () => {
          if (update.changed && viewers.adapter.rooms.has(chartRoom(chartId)))
            send(chartId, update);
          else updates.delete(chartId);
        },
        VIEW_UPDATE_GAP_MS + cells / CELLS_PER_GAP_MS,
      );
      update.timer.unref();
    }
  }
  changeListeners.set(io, (chartId) => {
    if (closed) return;
    const running = updates.get(chartId);
    if (running !== undefined) {
      running.changed = true;
      return;
    }
    const update = { changed: true };
    updates.set(chartId, update);
    send(chartId, update);
  });

  type Viewer = Parameters<Parameters<typeof viewers.use>[0]>[0];
  const open = async (socket: Viewer, token: string) => {
    let session: ActiveSession | null = null;
    const link = await openShareLink(db, token, async () => {
      session = await currentSession(socket);
      return session === null ? null : (session as ActiveSession).user.id;
    });
    return { link, sessionId: (session as ActiveSession | null)?.sessionId ?? null };
  };

  viewers.use((socket, next) => {
    const accept = async (): Promise<string | null> => {
      if (!allow(clientIp(socket))) return "rate_limited";
      const parsed = handshakeSchema.safeParse(socket.handshake.auth);
      if (!parsed.success) return "gone";
      const { link, sessionId } = await open(socket, parsed.data.token);
      if (typeof link === "string") return link;
      const { linkId, chart, userId } = link;
      socket.data = { linkId, chartId: chart.chartId, userId, sessionId };
      return null;
    };
    accept().then(
      (refusal) => {
        if (refusal === null) next();
        else next(new Error(refusal));
      },
      (err: unknown) => {
        log.error({ err }, "opening a share link by socket failed");
        next(new Error("unavailable"));
      },
    );
  });

  viewers.on("connection", (socket) => {
    const { linkId, chartId, sessionId } = socket.data as ViewData;
    const { token, version } = handshakeSchema.parse(socket.handshake.auth);
    void socket.join([
      shareRoom(linkId),
      chartRoom(chartId),
      ...(sessionId === null ? [] : [sessionRoom(sessionId)]),
    ]);
    // Viewers only receive: the page never sends anything.
    socket.onAny(() => socket.disconnect(true));

    let expiry: NodeJS.Timeout | undefined;
    const end = (reason: ShareEndReason) => {
      socket.emit("view:ended", { reason });
      socket.disconnect(true);
    };
    /** Ends at the expiry time itself; a timer cannot wait longer than about 24 days. */
    const watchExpiry = (expiresAt: Date) => {
      const left = expiresAt.getTime() - Date.now();
      if (left <= 0) {
        end("gone");
        return;
      }
      expiry = setTimeout(() => watchExpiry(expiresAt), Math.min(left, 2 ** 31 - 1));
      expiry.unref();
    };
    socket.on("disconnect", () => clearTimeout(expiry));

    // Now that it is in the rooms, a change or a revocation that came before is not missed.
    inOrder(chartId, async () => {
      const { link } = await open(socket, token);
      if (typeof link === "string") {
        end(link);
        return;
      }
      if (link.expiresAt !== null && socket.connected) watchExpiry(link.expiresAt);
      const now = await db.chart.findUnique({
        where: { id: chartId },
        select: { revision: true, dataset: { select: { revision: true } } },
      });
      if (now === null) {
        end("gone");
        return;
      }
      const { revision, dataset } = now;
      if (viewVersion({ revision, datasetRevision: dataset.revision }) === version) return;
      const chart = await read(chartId);
      if (chart !== null) socket.emit("view:chart", chart);
    }).catch((err: unknown) => {
      log.error({ err, chartId }, "a share link viewer could not catch up");
      // It connects again and gets another chance.
      socket.disconnect(true);
    });
  });

  return {
    async close() {
      closed = true;
      changeListeners.delete(io);
      for (const { timer } of updates.values()) clearTimeout(timer);
      await Promise.all(reads.values());
    },
  };
}
