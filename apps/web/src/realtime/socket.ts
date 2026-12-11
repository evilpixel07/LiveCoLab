import type {
  ChartJoinAck,
  OpAppliedPayload,
  OpRejectedPayload,
  OpSubmitAck,
  OpSubmitPayload,
} from "@livecolab/shared";
import { createContext, useContext, type Context } from "react";
import { io, type Socket } from "socket.io-client";
import type { ChartChannel, ChartChannelHandlers } from "../charts/store";

/**
 * Opens the signed-in user's Socket.IO connection to this site, WebSocket transport only. The
 * browser sends the session cookie and the page's Origin with the handshake, and the server
 * refuses it without both. The caller closes it with `disconnect()` when the session changes.
 *
 * Reconnect handling beyond rejoining an open chart (`session:revoked`, replay, resubmission)
 * comes with the reconnect work.
 */
export function connectRealtime(): Socket {
  return io({ transports: ["websocket"] });
}

/** The signed-in user's connection; null while signed out. */
export const RealtimeContext: Context<Socket | null> = createContext<Socket | null>(null);

export function useRealtime(): Socket | null {
  return useContext(RealtimeContext);
}

/** The chart events of `socket`, for the chart store. */
export function chartChannel(socket: Socket): ChartChannel {
  return {
    join(chartId, onAck) {
      socket.emit("chart:join", { chartId }, (ack: ChartJoinAck) => onAck(ack));
    },
    leave(chartId) {
      socket.emit("chart:leave", { chartId });
    },
    submit(op: OpSubmitPayload, onAck) {
      socket.emit("op:submit", op, (ack: OpSubmitAck) => onAck(ack));
    },
    listen(handlers: ChartChannelHandlers) {
      const applied = (payload: OpAppliedPayload) => handlers.applied(payload);
      const rejected = (payload: OpRejectedPayload) => handlers.rejected(payload);
      const reconnected = () => handlers.reconnected();
      socket.on("chart:snapshot", handlers.snapshot);
      socket.on("op:applied", applied);
      socket.on("op:rejected", rejected);
      socket.io.on("reconnect", reconnected);
      return () => {
        socket.off("chart:snapshot", handlers.snapshot);
        socket.off("op:applied", applied);
        socket.off("op:rejected", rejected);
        socket.io.off("reconnect", reconnected);
      };
    },
  };
}
