import { chartLevelAllows, presenceCursorPayloadSchema } from "@livecolab/shared";
import { chartRoom } from "./chart-room.js";
import type { RealtimeSocket } from "./server.js";

export interface PresenceDeps {
  /** Whether the user may send another cursor now: the `CURSOR_RATE_LIMIT` bucket. */
  allowCursor: (userId: string) => boolean;
}

/**
 * `presence:cursor {chartId, x, y}` (COL-01, ARCHITECTURE.md section 10): passes the sender's
 * pointer, in chart coordinates, to the chart's other viewers. A move is volatile, so a slow
 * client drops moves rather than queue them; the pointer leaving the plot (null) is always
 * delivered, so no cursor stays behind. Nothing is saved and the database is never asked.
 *
 * The socket must have joined the chart, and its level there must allow `presence.cursor`. That
 * level is the one `can()` found from the stored chart and membership at `chart:join`, and live
 * revocation keeps it current, so an event as frequent as this one loads no records. Invalid
 * payloads, charts not joined, and cursors past the user's `CURSOR_RATE_LIMIT` are dropped
 * without an answer. The presence list itself (`presence:state`) is sent by `chart-room.ts`.
 */
export function registerPresenceHandlers(socket: RealtimeSocket, { allowCursor }: PresenceDeps) {
  socket.on("presence:cursor", (payload) => {
    const parsed = presenceCursorPayloadSchema.safeParse(payload);
    if (!parsed.success) return;
    const { chartId, x, y } = parsed.data;
    const level = Object.hasOwn(socket.data.charts, chartId) ? socket.data.charts[chartId] : null;
    if (level == null || !chartLevelAllows(level, "presence.cursor")) return;
    const { userId } = socket.data;
    if (!allowCursor(userId)) return;
    const room = socket.to(chartRoom(chartId));
    (x === null ? room : room.volatile).emit("presence:cursor", { chartId, userId, x, y });
  });
}
