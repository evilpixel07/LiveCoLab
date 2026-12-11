import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { io, type Socket } from "socket.io-client";
import { SESSION_COOKIE } from "../auth/session.js";
import { chartRoom } from "../socket/chart-room.js";
import { TEST_APP_ORIGIN } from "./http.js";

/** The event `broadcastToChart` sends. */
export const TEST_BROADCAST = "test:broadcast";

/**
 * Sends a test-only event to everyone in a chart's room, standing in for the chart updates the
 * operation pipeline will broadcast. Production code never sends it.
 */
export function broadcastToChart(app: FastifyInstance, chartId: string, seq: number): void {
  const room = app.io.to(chartRoom(chartId)) as unknown as {
    emit(event: string, payload: unknown): boolean;
  };
  room.emit(TEST_BROADCAST, { chartId, seq });
}

/** Starts the app on a free loopback port and returns its base URL. */
export async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

export interface OpenSocketOptions {
  /** Raw session token sent as the session cookie. Omitted: no cookie. */
  session?: string;
  /** The handshake's Origin header. Default: the test app origin. `null` sends none. */
  origin?: string | null;
}

/**
 * Opens a Socket.IO connection the way the web app does (WebSocket transport, no reconnects).
 * Resolves once the server accepts it, or rejects with the `connect_error`.
 */
export function openSocket(
  url: string,
  { session, origin = TEST_APP_ORIGIN }: OpenSocketOptions = {},
): Promise<Socket> {
  const extraHeaders: Record<string, string> = {};
  if (origin !== null) extraHeaders.origin = origin;
  if (session !== undefined) extraHeaders.cookie = `${SESSION_COOKIE}=${session}`;
  const socket = io(url, {
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
    extraHeaders,
  });
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", (err) => {
      socket.close();
      reject(err);
    });
  });
}
