import {
  CURSOR_INTERVAL_MS,
  presenceCursorEventSchema,
  presenceStatePayloadSchema,
  type PresenceCursorPayload,
  type PresenceUser,
} from "@livecolab/shared";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Socket } from "socket.io-client";

/** A position in the chart's own coordinates (see `presenceCursorPayloadSchema`). */
export interface ChartPoint {
  x: number;
  y: number;
}

/** Another person's cursor, with what is needed to draw it. */
export interface CollaboratorCursor extends PresenceUser, ChartPoint {}

export interface PresenceStoreOptions {
  chartId: string;
  /** The signed-in user, left out of the list (owner, PRD D56). */
  selfId: string;
  /** Sends a cursor; `reliable` for the pointer leaving, which must not be dropped. */
  send: (payload: PresenceCursorPayload, reliable: boolean) => void;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => () => void;
}

const NO_USERS: readonly PresenceUser[] = [];
const NO_CURSORS: readonly CollaboratorCursor[] = [];

const browserTimer = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/**
 * Who else is on one chart, and where their cursors are (COL-01). The list comes whole in each
 * `presence:state`; cursors come in `presence:cursor` and go with their person. This viewer's own
 * cursor is sent at most once per `CURSOR_INTERVAL_MS`, the last position always (a trailing
 * send), and only while someone else is there to see it. Nothing is stored beyond the page.
 */
export class PresenceStore {
  private users: readonly PresenceUser[] = NO_USERS;
  private positions = new Map<string, ChartPoint>();
  private cursors: readonly CollaboratorCursor[] = NO_CURSORS;
  private readonly userListeners = new Set<() => void>();
  private readonly cursorListeners = new Set<() => void>();
  private lastSent = -Infinity;
  /** The position waiting for the interval to pass. */
  private waiting: ChartPoint | null = null;
  private cancelTimer: (() => void) | null = null;
  /** Whether the others last saw a cursor from this viewer (so one null hides it). */
  private showing = false;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, ms: number) => () => void;

  constructor(private readonly options: PresenceStoreOptions) {
    this.now = options.now ?? (() => performance.now());
    this.setTimer = options.setTimer ?? browserTimer;
  }

  getUsers = (): readonly PresenceUser[] => this.users;
  getCursors = (): readonly CollaboratorCursor[] => this.cursors;

  subscribeUsers = (listener: () => void): (() => void) => {
    this.userListeners.add(listener);
    return () => this.userListeners.delete(listener);
  };

  subscribeCursors = (listener: () => void): (() => void) => {
    this.cursorListeners.add(listener);
    return () => this.cursorListeners.delete(listener);
  };

  /** A `presence:state` from the server; another chart's, or a malformed one, is ignored. */
  applyState(payload: unknown): void {
    const parsed = presenceStatePayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.chartId !== this.options.chartId) return;
    const others = parsed.data.users.filter((user) => user.userId !== this.options.selfId);
    this.users = others.length === 0 ? NO_USERS : others;
    const listed = new Set(others.map((user) => user.userId));
    for (const userId of this.positions.keys()) {
      if (!listed.has(userId)) this.positions.delete(userId);
    }
    this.emit(this.userListeners);
    this.updateCursors();
  }

  /** A `presence:cursor` from the server: null coordinates hide that person's cursor. */
  applyCursor(payload: unknown): void {
    const parsed = presenceCursorEventSchema.safeParse(payload);
    if (!parsed.success) return;
    const { chartId, userId, x, y } = parsed.data;
    if (chartId !== this.options.chartId || userId === this.options.selfId) return;
    if (x === null || y === null) {
      if (!this.positions.delete(userId)) return;
    } else {
      this.positions.set(userId, { x, y });
    }
    this.updateCursors();
  }

  /** The connection dropped or the chart is closed: no one is known to be here. */
  clear(): void {
    this.showing = false;
    this.positions.clear();
    if (this.users !== NO_USERS) {
      this.users = NO_USERS;
      this.emit(this.userListeners);
    }
    this.updateCursors();
  }

  /** This viewer's pointer moved on the chart, or left it (null). */
  move(point: ChartPoint | null): void {
    if (point === null) {
      this.cancel();
      this.waiting = null;
      if (!this.showing) return;
      this.showing = false;
      this.options.send({ chartId: this.options.chartId, x: null, y: null }, true);
      return;
    }
    if (this.users.length === 0) return;
    this.waiting = point;
    if (this.cancelTimer !== null) return;
    const wait = this.lastSent + CURSOR_INTERVAL_MS - this.now();
    if (wait <= 0) this.flush();
    else this.cancelTimer = this.setTimer(() => this.flush(), wait);
  }

  stop(): void {
    this.cancel();
    this.waiting = null;
  }

  private flush(): void {
    this.cancelTimer = null;
    const point = this.waiting;
    if (point === null) return;
    this.waiting = null;
    this.lastSent = this.now();
    this.showing = true;
    this.options.send({ chartId: this.options.chartId, ...point }, false);
  }

  private cancel(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private updateCursors(): void {
    const next: CollaboratorCursor[] = [];
    for (const user of this.users) {
      const at = this.positions.get(user.userId);
      if (at !== undefined) next.push({ ...user, ...at });
    }
    if (next.length === 0 && this.cursors.length === 0) return;
    this.cursors = next.length === 0 ? NO_CURSORS : next;
    this.emit(this.cursorListeners);
  }

  private emit(listeners: ReadonlySet<() => void>): void {
    for (const listener of listeners) listener();
  }
}

const noSubscription = () => () => undefined;
const noUsers = () => NO_USERS;

/**
 * The chart's presence over the signed-in user's socket: the store, and the other people on the
 * chart now. The server sends the list after every join, so it fills again after a reconnect.
 */
export function usePresence(
  socket: Socket | null,
  chartId: string,
  selfId: string | undefined,
): { store: PresenceStore | null; users: readonly PresenceUser[] } {
  const store = useMemo(
    () =>
      socket === null || selfId === undefined
        ? null
        : new PresenceStore({
            chartId,
            selfId,
            send: (payload, reliable) =>
              (reliable ? socket : socket.volatile).emit("presence:cursor", payload),
          }),
    [socket, chartId, selfId],
  );
  useEffect(() => {
    if (socket === null || store === null) return;
    const onState = (payload: unknown) => store.applyState(payload);
    const onCursor = (payload: unknown) => store.applyCursor(payload);
    const onGone = () => store.clear();
    const onAccess = (payload: { chartId?: unknown; level?: unknown }) => {
      if (payload.chartId === chartId && payload.level === "none") store.clear();
    };
    // A hidden tab's pointer is not on the chart.
    const onVisibility = () => {
      if (document.visibilityState === "hidden") store.move(null);
    };
    socket.on("presence:state", onState);
    socket.on("presence:cursor", onCursor);
    socket.on("disconnect", onGone);
    socket.on("access:changed", onAccess);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      store.move(null);
      store.stop();
      socket.off("presence:state", onState);
      socket.off("presence:cursor", onCursor);
      socket.off("disconnect", onGone);
      socket.off("access:changed", onAccess);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [socket, store, chartId]);
  const users = useSyncExternalStore(
    store?.subscribeUsers ?? noSubscription,
    store?.getUsers ?? noUsers,
  );
  return { store, users };
}
