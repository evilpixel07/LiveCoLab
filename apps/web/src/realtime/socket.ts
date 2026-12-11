import { io, type Socket } from "socket.io-client";

/**
 * Opens the signed-in user's Socket.IO connection to this site, WebSocket transport only. The
 * browser sends the session cookie and the page's Origin with the handshake, and the server
 * refuses it without both. The caller closes it with `disconnect()` when the session changes.
 *
 * Only the connection exists so far: the chart store adds `chart:join`, operations, and
 * reconnect handling (`session:revoked`, replay) on top of this socket.
 */
export function connectRealtime(): Socket {
  return io({ transports: ["websocket"] });
}
