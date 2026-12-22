import { z } from "zod";

/**
 * Collaborators' colors: the five DESIGN.md series colors, by index (indigo, teal, orange,
 * raspberry, blue). Each person keeps one, worked out from their account (owner, PRD D56).
 */
export const PRESENCE_COLOR_COUNT = 5;

/** A client sends its cursor at most once per 50 ms, 20 times per second (AC-COL-01-2). */
export const CURSOR_INTERVAL_MS = 50;

/**
 * Cursor events the server passes on per user: `burst` at once, refilled at `perSecond`; the
 * rest are dropped, never queued. 20 per second is AC-COL-01-2; the burst is a PROPOSAL, room
 * for network jitter between a client's evenly spaced sends.
 */
export const CURSOR_RATE_LIMIT = { burst: 10, perSecond: 20 } as const;

/**
 * `presence:cursor` from a client: its pointer on a joined chart, sent volatile and never saved.
 * `x` and `y` are in the chart's own coordinates: a value on a number axis, and a category's
 * index on a category axis, plus the fraction of its band (−0.5 to 0.5 around it), so a cursor
 * lands on the same data however each viewer zoomed. Both are null when the pointer left the plot.
 */
export const presenceCursorPayloadSchema = z.union([
  z.strictObject({ chartId: z.uuid(), x: z.number(), y: z.number() }),
  z.strictObject({ chartId: z.uuid(), x: z.null(), y: z.null() }),
]);
export type PresenceCursorPayload = z.infer<typeof presenceCursorPayloadSchema>;

/** `presence:cursor` as the server passes it on to the chart's other viewers. */
export const presenceCursorEventSchema = z.strictObject({
  chartId: z.uuid(),
  userId: z.uuid(),
  x: z.number().nullable(),
  y: z.number().nullable(),
});
export type PresenceCursorEvent = z.infer<typeof presenceCursorEventSchema>;

export const presenceUserSchema = z.strictObject({
  userId: z.uuid(),
  name: z.string(),
  color: z
    .int()
    .min(0)
    .max(PRESENCE_COLOR_COUNT - 1),
});
export type PresenceUser = z.infer<typeof presenceUserSchema>;

/** `presence:state`: everyone on the chart now, each person once, sent on every join and leave. */
export const presenceStatePayloadSchema = z.strictObject({
  chartId: z.uuid(),
  users: z.array(presenceUserSchema),
});
export type PresenceStatePayload = z.infer<typeof presenceStatePayloadSchema>;

/** A person's color index, the same on every chart and every device (FNV-1a of the user ID). */
export function presenceColor(userId: string): number {
  let hash = 0x811c9dc5;
  for (let at = 0; at < userId.length; at += 1) {
    hash ^= userId.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % PRESENCE_COLOR_COUNT;
}
