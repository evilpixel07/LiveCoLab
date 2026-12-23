import type {
  AccessChangedPayload,
  ChartJoinAck,
  ChartJoinPayload,
  OpAppliedPayload,
  OpRejectedPayload,
  OpSubmitAck,
  OpSubmitPayload,
} from "@livecolab/shared";
import { createContext, useContext, type Context } from "react";
import { io, type Socket } from "socket.io-client";
import type { ChartChannel, ChartChannelHandlers } from "../charts/store";

/** Reconnect backoff: 1 s doubling to at most 30 s, each delay varied by up to ±50 %. */
export const RECONNECT_BACKOFF = { minMs: 1000, maxMs: 30_000, jitter: 0.5 } as const;

/**
 * Opens the signed-in user's Socket.IO connection to this site, WebSocket transport only. The
 * browser sends the session cookie and the page's Origin with the handshake, and the server
 * refuses it without both. A dropped connection is retried with `RECONNECT_BACKOFF`. The caller
 * closes it with `disconnect()` when the session changes.
 */
export function connectRealtime(): Socket {
  return io({
    transports: ["websocket"],
    reconnectionDelay: RECONNECT_BACKOFF.minMs,
    reconnectionDelayMax: RECONNECT_BACKOFF.maxMs,
    randomizationFactor: RECONNECT_BACKOFF.jitter,
  });
}

/** The delay before retry number `attempt` (0 first), the same backoff Socket.IO uses. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const { minMs, maxMs, jitter } = RECONNECT_BACKOFF;
  const base = Math.min(maxMs, minMs * 2 ** attempt);
  const varied = base * (1 + jitter * (random() * 2 - 1));
  return Math.round(Math.min(maxMs, Math.max(minMs, varied)));
}

/**
 * Calls `onEnded` once when the socket's session ends: the server sent `session:revoked`, or a
 * (re)connection was refused with `unauthenticated` because the session was revoked or expired
 * while the user was offline. A connection refused for another reason (such as `unavailable`)
 * stops Socket.IO's own retries, so it is retried here with the same backoff. Returns the
 * function that stops watching.
 */
export function watchSession(socket: Socket, onEnded: () => void): () => void {
  let ended = false;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    if (ended) return;
    ended = true;
    onEnded();
  };
  const onConnectError = (err: Error) => {
    if (err.message === "unauthenticated") {
      end();
      return;
    }
    if (socket.active || ended) return;
    clearTimeout(retry);
    retry = setTimeout(() => socket.connect(), backoffDelay(attempt));
    attempt += 1;
  };
  const onConnect = () => {
    attempt = 0;
  };
  socket.on("session:revoked", end);
  socket.on("connect_error", onConnectError);
  socket.on("connect", onConnect);
  return () => {
    clearTimeout(retry);
    socket.off("session:revoked", end);
    socket.off("connect_error", onConnectError);
    socket.off("connect", onConnect);
  };
}

/**
 * Reconnects after a server shutdown (a deploy or restart, ARCHITECTURE.md section 13). The
 * server sends `server:shutdown`, then disconnects the socket itself, and Socket.IO does not retry
 * a disconnect the server asked for; so after `server:shutdown` it is retried here with
 * `RECONNECT_BACKOFF`, whose jitter spreads clients out over the new instance. Further failures
 * are retried by Socket.IO (or by `watchSession` for refused handshakes). Returns the function that
 * stops watching.
 */
export function reconnectAfterShutdown(socket: Socket): () => void {
  let shuttingDown = false;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const onShutdown = () => {
    shuttingDown = true;
  };
  const onDisconnect = (reason: string) => {
    if (!shuttingDown || reason !== "io server disconnect") return;
    clearTimeout(retry);
    retry = setTimeout(() => socket.connect(), backoffDelay(attempt));
    attempt += 1;
  };
  const onConnect = () => {
    shuttingDown = false;
    attempt = 0;
  };
  socket.on("server:shutdown", onShutdown);
  socket.on("disconnect", onDisconnect);
  socket.on("connect", onConnect);
  return () => {
    clearTimeout(retry);
    socket.off("server:shutdown", onShutdown);
    socket.off("disconnect", onDisconnect);
    socket.off("connect", onConnect);
  };
}

/** The signed-in user's connection; null while signed out. */
export const RealtimeContext: Context<Socket | null> = createContext<Socket | null>(null);

export function useRealtime(): Socket | null {
  return useContext(RealtimeContext);
}

/**
 * The chart events of `socket`, for the chart store. Joins and submissions are not sent while
 * the socket is disconnected (Socket.IO would buffer them and send them on reconnect, before the
 * store has rejoined); the store sends them again once it has.
 */
export function chartChannel(socket: Socket): ChartChannel {
  return {
    connected() {
      return socket.connected;
    },
    join(payload: ChartJoinPayload, onAck) {
      if (!socket.connected) return;
      socket.emit("chart:join", payload, (ack: ChartJoinAck) => onAck(ack));
    },
    leave(chartId) {
      if (!socket.connected) return;
      socket.emit("chart:leave", { chartId });
    },
    submit(op: OpSubmitPayload, onAck) {
      if (!socket.connected) return;
      socket.emit("op:submit", op, (ack: OpSubmitAck) => onAck(ack));
    },
    listen(handlers: ChartChannelHandlers) {
      const applied = (payload: OpAppliedPayload) => handlers.applied(payload);
      const rejected = (payload: OpRejectedPayload) => handlers.rejected(payload);
      const accessChanged = (payload: AccessChangedPayload) => handlers.accessChanged(payload);
      const connected = () => handlers.connected();
      const disconnected = () => handlers.disconnected();
      const serverShutdown = () => handlers.serverShutdown();
      socket.on("chart:snapshot", handlers.snapshot);
      socket.on("chart:replay", handlers.replay);
      socket.on("op:applied", applied);
      socket.on("op:rejected", rejected);
      socket.on("access:changed", accessChanged);
      socket.on("dataset:updated", handlers.datasetUpdated);
      socket.on("dataset:refresh_failed", handlers.refreshFailed);
      socket.on("dataset:checked", handlers.sourceChecked);
      socket.on("chart:restored", handlers.restored);
      socket.on("connect", connected);
      socket.on("disconnect", disconnected);
      socket.on("server:shutdown", serverShutdown);
      return () => {
        socket.off("chart:snapshot", handlers.snapshot);
        socket.off("chart:replay", handlers.replay);
        socket.off("op:applied", applied);
        socket.off("op:rejected", rejected);
        socket.off("access:changed", accessChanged);
        socket.off("dataset:updated", handlers.datasetUpdated);
        socket.off("dataset:refresh_failed", handlers.refreshFailed);
        socket.off("dataset:checked", handlers.sourceChecked);
        socket.off("chart:restored", handlers.restored);
        socket.off("connect", connected);
        socket.off("disconnect", disconnected);
        socket.off("server:shutdown", serverShutdown);
      };
    },
  };
}
