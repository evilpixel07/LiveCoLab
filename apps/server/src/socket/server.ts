import type { IncomingHttpHeaders } from "node:http";
import { attachViewers, viewersChangedHere, viewNamespace } from "../share/live.js";
import { SHARED_VIEW_RATE_LIMIT } from "../share/publicRoutes.js";
import type { RateLimit } from "../auth/routes.js";
import {
  OP_RATE_LIMIT,
  ANNOTATION_RATE_LIMIT,
  CHAT_RATE_LIMIT,
  CURSOR_RATE_LIMIT,
  type AccessChangedPayload,
  type AnnotationCreatedPayload,
  type AnnotationDeletedPayload,
  type AnnotationUpdatedPayload,
  type CommentPayload,
  type ChartLevel,
  type ChatClosedPayload,
  type ChatMessage,
  type ChartReplayPayload,
  type ComparisonUpdatedPayload,
  type DatasetCheckedPayload,
  type DatasetRefreshFailedPayload,
  type DatasetUpdatedPayload,
  type OpAppliedPayload,
  type OpRejectedPayload,
  type PresenceCursorEvent,
  type PresenceStatePayload,
  type ChartRestoredPayload,
  type VersionCreatedPayload,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { Server, type Socket } from "socket.io";
import { SESSION_COOKIE, findActiveSession, type ActiveSession } from "../auth/session.js";
import type { ChartSnapshot } from "../charts/snapshot.js";
import { DEFAULT_OP_RETENTION } from "../config.js";
import type { Db } from "../db.js";
import { InFlight } from "../ops/in-flight.js";
import { OrderedDelivery } from "../ops/ordered-delivery.js";
import {
  OP_TRANSACTION_LIMITS,
  registerOpHandlers,
  userTokenBuckets,
  type OpTransactionLimits,
} from "../ops/pipeline.js";
import { registerAnnotationHandlers } from "../annotations/events.js";
import { registerChatHandlers, userWindowLimit } from "../chat/events.js";
import {
  DEFAULT_CHECKPOINTS,
  createCheckpoints,
  type Checkpoints,
  type CheckpointThresholds,
} from "../versions/checkpoints.js";
import { announcePresence, announcePresenceHere, registerChartRoomHandlers } from "./chart-room.js";
import { registerPresenceHandlers } from "./presence.js";
import { SESSION_SWEEP_INTERVAL_MS, createRevocation, type Revocation } from "./revocation.js";
import { isClustered, joinCluster, type InterServerEvents, type RedisClients } from "./cluster.js";
import { sharedLimits } from "../ops/shared-limits.js";

/** Events the server sends on the `/` namespace (ARCHITECTURE.md section 10). */
export interface ServerToClientEvents {
  "chart:snapshot": (snapshot: ChartSnapshot & { chartId: string }) => void;
  "chart:replay": (replay: ChartReplayPayload) => void;
  "session:revoked": (payload: Record<string, never>) => void;
  /** This instance is shutting down; reconnect (to the new instance after a deploy). */
  "server:shutdown": (payload: Record<string, never>) => void;
  "access:changed": (payload: AccessChangedPayload) => void;
  "op:applied": (payload: OpAppliedPayload) => void;
  "op:rejected": (payload: OpRejectedPayload) => void;
  "dataset:updated": (payload: DatasetUpdatedPayload) => void;
  "dataset:refresh_failed": (payload: DatasetRefreshFailedPayload) => void;
  "dataset:checked": (payload: DatasetCheckedPayload) => void;
  "comparison:updated": (payload: ComparisonUpdatedPayload) => void;
  "annotation:created": (payload: AnnotationCreatedPayload) => void;
  "annotation:updated": (payload: AnnotationUpdatedPayload) => void;
  "annotation:deleted": (payload: AnnotationDeletedPayload) => void;
  "comment:created": (payload: CommentPayload) => void;
  "comment:updated": (payload: CommentPayload) => void;
  "comment:deleted": (payload: CommentPayload) => void;
  "presence:state": (payload: PresenceStatePayload) => void;
  "presence:cursor": (payload: PresenceCursorEvent) => void;
  "chart:restored": (payload: ChartRestoredPayload) => void;
  "chart:version_created": (payload: VersionCreatedPayload) => void;
  "chat:message": (payload: ChatMessage) => void;
  "chat:closed": (payload: ChatClosedPayload) => void;
}

/** Events clients send. Payloads and acks are untrusted, so handlers validate both. */
export interface ClientToServerEvents {
  "chart:join": (payload: unknown, ack: unknown) => void;
  "chart:leave": (payload: unknown, ack: unknown) => void;
  "op:submit": (payload: unknown, ack: unknown) => void;
  "annotation:create": (payload: unknown, ack: unknown) => void;
  "annotation:update": (payload: unknown, ack: unknown) => void;
  "annotation:delete": (payload: unknown, ack: unknown) => void;
  "comment:create": (payload: unknown, ack: unknown) => void;
  "comment:update": (payload: unknown, ack: unknown) => void;
  "comment:delete": (payload: unknown, ack: unknown) => void;
  "presence:cursor": (payload: unknown) => void;
  "chat:join": (payload: unknown, ack: unknown) => void;
  "chat:send": (payload: unknown, ack: unknown) => void;
}

/** What the handshake stores on each socket. */
export interface SocketData {
  sessionId: string;
  userId: string;
  /** The user's display name as of the handshake or their last `chart:join`, shown in presence. */
  name: string;
  /** The caller's level on each joined chart, by chart ID, as of its last `chart:join`. */
  charts: Record<string, ChartLevel>;
}

export type RealtimeServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;
export type RealtimeSocket = Socket<ClientToServerEvents, ServerToClientEvents, object, SocketData>;

declare module "fastify" {
  interface FastifyInstance {
    /** The Socket.IO server on this app's HTTP server. */
    io: RealtimeServer;
    /** Cuts off connected sockets when a session ends or access drops. */
    realtime: Revocation;
    /**
     * Each chart's and dataset's broadcasts in revision order (`chart:<id>`, `dataset:<id>`).
     * A route that advances a revision reserves a slot while it holds the revision row lock.
     */
    delivery: OrderedDelivery;
    /** Automatic versions of charts, and the first version of charts that have none. */
    checkpoints: Checkpoints;
    /**
     * Starts a graceful shutdown of the real-time layer: refuses new connections, sends
     * `server:shutdown` to every socket, and resolves `true` once every operation received so far
     * was committed or rejected and acknowledged, or `false` if some remain after `timeoutMs`.
     */
    drainRealtime: (timeoutMs: number) => Promise<boolean>;
  }
}

/**
 * Largest message a client may send: 64 KiB (65,536 bytes, owner-approved, PRD decision D21).
 * Socket.IO's default is 1 MB; no client event needs more than the 16 KB operation cap plus
 * framing.
 */
export const SOCKET_MAX_MESSAGE_BYTES = 64 * 1024;

export interface SocketServerOptions {
  db: Db;
  /** Handshakes must come from this Origin (`Config.appOrigin`). */
  appOrigin: string;
  /** How often one IP may connect to a shared chart. Default: `SHARED_VIEW_RATE_LIMIT`. */
  sharedViewRateLimit?: RateLimit;
  /** As `AppOptions.trustProxyHops`. */
  trustProxyHops?: number;
  /** Connections to Redis, when there are several instances. Default: this is the only one. */
  redis?: RedisClients | null;
  /** How often to end the sessions of sockets whose session expired. Default: 30 s. */
  sessionSweepIntervalMs?: number;
  /** Overrides the operation transaction limits. Default: `OP_TRANSACTION_LIMITS`. */
  opTransactionLimits?: OpTransactionLimits;
  /** Operations per scope a rejoin may replay. Default: `DEFAULT_OP_RETENTION` (1,000). */
  opRetention?: number;
  /** When charts get automatic versions. Default: `DEFAULT_CHECKPOINTS`. */
  checkpoints?: CheckpointThresholds;
}

/** The rooms a socket joins at connection, used to reach one session or every session of a user. */
export function sessionRoom(sessionId: string): string {
  return `session:${sessionId}`;
}
export function userRoom(userId: string): string {
  return `user:${userId}`;
}

/**
 * The client's address of a handshake, by the same rule as `request.ip`: with `hops` trusted
 * proxies, that many entries from the right of `X-Forwarded-For`; otherwise the peer.
 */
export function clientAddress(
  { headers, address }: { headers: IncomingHttpHeaders; address: string },
  hops: number,
): string {
  const forwarded = [headers["x-forwarded-for"] ?? []].flat().join(",");
  const chain = [...forwarded.split(","), address].map((part) => part.trim()).filter(Boolean);
  return chain[Math.max(0, chain.length - 1 - hops)] ?? address;
}

/**
 * Attaches Socket.IO to the app's HTTP server at `/socket.io`, WebSocket transport only
 * (ARCHITECTURE.md sections 6.3 and 7). A handshake is refused unless its Origin is
 * `appOrigin` and its session cookie names an active session, checked exactly as HTTP requests
 * are. Accepted sockets join `session:<id>` and `user:<id>` and may join chart rooms.
 * `app.realtime` cuts connected sockets off when their session ends or their access drops.
 */
export function attachSocketServer(
  app: FastifyInstance,
  {
    db,
    appOrigin,
    sessionSweepIntervalMs = SESSION_SWEEP_INTERVAL_MS,
    opTransactionLimits = OP_TRANSACTION_LIMITS,
    opRetention = DEFAULT_OP_RETENTION,
    checkpoints: thresholds = DEFAULT_CHECKPOINTS,
    sharedViewRateLimit = SHARED_VIEW_RATE_LIMIT,
    trustProxyHops = 0,
    redis = null,
  }: SocketServerOptions,
) {
  // Set by `drainRealtime`: no new connections on an instance that is shutting down.
  let stopping = false;
  const io: RealtimeServer = new Server(app.server, {
    path: "/socket.io",
    serveClient: false,
    transports: ["websocket"],
    maxHttpBufferSize: SOCKET_MAX_MESSAGE_BYTES,
    // Runs before the WebSocket upgrade. Browsers always send Origin on WebSocket handshakes, so
    // a missing or foreign Origin is refused with 403 (SEC-11).
    allowRequest: (request, callback) => {
      callback(null, !stopping && request.headers.origin === appOrigin);
    },
  });

  if (redis !== null) joinCluster(io, redis);

  /** The active session for the socket's handshake cookie, validated as for HTTP requests. */
  async function currentSession(
    socket: Pick<RealtimeSocket, "handshake">,
  ): Promise<ActiveSession | null> {
    const header = socket.handshake.headers.cookie;
    const token = header === undefined ? undefined : app.parseCookie(header)[SESSION_COOKIE];
    return token === undefined ? null : findActiveSession(db, token);
  }

  /** Tells the socket its session ended, then disconnects it (ARCHITECTURE.md section 6.4). */
  function endSession(socket: RealtimeSocket): void {
    socket.emit("session:revoked", {});
    socket.disconnect(true);
  }

  io.use((socket, next) => {
    currentSession(socket).then(
      (session) => {
        if (session === null) {
          next(new Error("unauthenticated"));
          return;
        }
        socket.data = {
          sessionId: session.sessionId,
          userId: session.user.id,
          name: session.user.displayName,
          charts: {},
        };
        next();
      },
      (err: unknown) => {
        app.log.error({ err }, "socket handshake: session lookup failed");
        next(new Error("unavailable"));
      },
    );
  });

  const delivery = new OrderedDelivery();
  const checkpoints = createCheckpoints({ db, io, log: app.log, thresholds });
  const limits = sharedLimits(redis?.commands ?? null, app.log);
  const allowUser = limits.bucket("ops", OP_RATE_LIMIT, userTokenBuckets(OP_RATE_LIMIT));
  // Annotations and comments draw from a bucket of their own, so they never slow down edits.
  const allowAnnotation = limits.bucket(
    "annotations",
    ANNOTATION_RATE_LIMIT,
    userTokenBuckets(ANNOTATION_RATE_LIMIT),
  );
  // Cursors past 20 per second per user are dropped (AC-COL-01-2). Counted on each instance: a
  // request to Redis for every move would cost more than the move.
  const allowCursor = userTokenBuckets(CURSOR_RATE_LIMIT);
  const allowChat = limits.window("chat", CHAT_RATE_LIMIT, userWindowLimit(CHAT_RATE_LIMIT));
  const inFlight = new InFlight();
  io.on("connection", (socket) => {
    void socket.join([sessionRoom(socket.data.sessionId), userRoom(socket.data.userId)]);
    registerChartRoomHandlers(socket, {
      db,
      outputCache: app.outputCache,
      log: app.log,
      opRetention,
      currentSession,
      endSession,
    });
    registerOpHandlers(socket, {
      db,
      io,
      log: app.log,
      delivery,
      checkpoints,
      allowUser,
      transactionLimits: opTransactionLimits,
      currentSession,
      endSession,
      inFlight,
    });
    registerAnnotationHandlers(socket, {
      db,
      io,
      delivery,
      log: app.log,
      allowUser: allowAnnotation,
      currentSession,
      endSession,
      inFlight,
    });
    registerPresenceHandlers(socket, { allowCursor });
    registerChatHandlers(socket, {
      db,
      io,
      delivery,
      log: app.log,
      allowUser: allowChat,
      currentSession,
      endSession,
      inFlight,
    });
    // The socket has left every room by now, so each chart it was on is told it left.
    socket.on("disconnect", () => {
      for (const chartId of Object.keys(socket.data.charts)) announcePresence(socket.nsp, chartId);
    });
  });

  const viewers = attachViewers({
    io,
    db,
    outputCache: app.outputCache,
    log: app.log,
    rateLimit: sharedViewRateLimit,
    clientIp: ({ handshake }) => clientAddress(handshake, trustProxyHops),
    currentSession,
  });

  const realtime = createRevocation({ io, db });
  // Sessions that expire, rather than log out, have no event to react to, so a timer finds them.
  // Share links that expire are found the same way.
  const sweep = setInterval(() => {
    // In case something another instance said was lost.
    if (isClustered(io)) {
      realtime.recheckEveryone().catch((err: unknown) => {
        app.log.error({ err }, "socket access sweep failed");
      });
    }
    realtime.sweepEndedSessions().catch((err: unknown) => {
      app.log.error({ err }, "socket session sweep failed");
    });
    realtime.sweepEndedShareLinks().catch((err: unknown) => {
      app.log.error({ err }, "share link sweep failed");
    });
  }, sessionSweepIntervalMs);
  sweep.unref();

  io.on("access:recompute", (scope) => {
    realtime.recomputeHere(scope).catch((err: unknown) => {
      app.log.error({ err }, "access change from another instance failed");
    });
  });
  io.on("chat:recheck", (userId) => {
    realtime.recheckChatHere(userId).catch((err: unknown) => {
      app.log.error({ err }, "chat access change from another instance failed");
    });
  });
  io.on("viewers:changed", (rooms) => viewersChangedHere(io, rooms));
  io.on("presence:changed", (chartId) => announcePresenceHere(io.of("/"), chartId));

  // Upgraded connections are not tracked by the HTTP server, so close them before it closes.
  app.addHook("preClose", async () => {
    clearInterval(sweep);
    io.local.disconnectSockets(true);
    viewNamespace(io).local.disconnectSockets(true);
    io.engine.close();
  });

  app.decorate("io", io);
  app.decorate("realtime", realtime);
  app.decorate("delivery", delivery);
  app.decorate("checkpoints", checkpoints);
  // Before the caller closes the database.
  app.addHook("onClose", async () => {
    await Promise.all([checkpoints.close(), viewers.close()]);
  });
  app.decorate("drainRealtime", (timeoutMs: number) => {
    stopping = true;
    // Only this instance's: the others stay.
    io.local.emit("server:shutdown", {});
    viewNamespace(io).local.emit("server:shutdown", {});
    return inFlight.idle(timeoutMs);
  });
}
