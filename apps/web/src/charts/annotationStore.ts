import {
  annotationCreatedPayloadSchema,
  annotationDeletedPayloadSchema,
  annotationListResponseSchema,
  annotationUpdatedPayloadSchema,
  commentPayloadSchema,
  type Annotation,
  type AnnotationAck,
  type AnnotationAnchor,
  type AnnotationErrorCode,
  type AnnotationStatus,
  type AnnotationSummary,
  type Comment,
} from "@livecolab/shared";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Socket } from "socket.io-client";
import { getJson } from "../lib/api";

// A chart's annotations and their threads (EXP-05): loaded once the chart is joined, and again
// after every rejoin, since events may have been missed while disconnected; kept current from
// the events the chart's room gets after each commit.

export type AnnotationsView =
  | { status: "loading" | "failed"; annotations: readonly Annotation[] }
  | { status: "ready"; annotations: readonly Annotation[] };

export type AnnotationsAnswer = { ok: true; annotations: Annotation[] } | { ok: false };

/** An event of the chart's room, as the store applies it. */
export type AnnotationEvent =
  | { kind: "created"; annotation: Annotation }
  | { kind: "updated"; annotation: AnnotationSummary }
  | { kind: "deleted"; annotationId: string }
  | { kind: "comment"; comment: Comment };

/** Puts `comment` in its place in the thread, replacing the one with its ID. */
function withComment(annotation: Annotation, comment: Comment): Annotation {
  const others = annotation.comments.filter(({ id }) => id !== comment.id);
  const comments = [...others, comment].sort((a, b) => a.position - b.position);
  return { ...annotation, comments };
}

export class AnnotationStore {
  private annotations = new Map<string, Annotation>();
  private status: AnnotationsView["status"] = "loading";
  private view: AnnotationsView = { status: "loading", annotations: [] };
  /** Events received while a load runs, applied again on top of what it returns. */
  private during: AnnotationEvent[] | null = null;
  private again = false;
  private stopped = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly load: () => Promise<AnnotationsAnswer>) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getView = (): AnnotationsView => this.view;

  /** Loads the threads as the server has them now, or once more after the load that runs. */
  reload(): void {
    this.stopped = false;
    if (this.during !== null) {
      this.again = true;
      return;
    }
    this.during = [];
    void this.load()
      .catch((): AnnotationsAnswer => ({ ok: false }))
      .then((answer) => this.take(answer));
  }

  /** Ignores loads that are still running, as when the chart is closed. */
  stop(): void {
    this.stopped = true;
  }

  /** An event of the chart's room. */
  apply(event: AnnotationEvent): void {
    this.during?.push(event);
    this.applyOne(event);
    this.show();
  }

  private take(answer: AnnotationsAnswer): void {
    const missed = this.during ?? [];
    this.during = null;
    if (this.stopped) return;
    if (answer.ok) {
      this.annotations = new Map(answer.annotations.map((a) => [a.id, a]));
      // Applying an event twice changes nothing, so those the load already has are harmless.
      for (const event of missed) this.applyOne(event);
      this.status = "ready";
    } else if (this.status !== "ready") this.status = "failed";
    this.show();
    if (this.again) {
      this.again = false;
      this.reload();
    }
  }

  private applyOne(event: AnnotationEvent): void {
    const { annotations } = this;
    switch (event.kind) {
      case "created":
        if (!annotations.has(event.annotation.id)) {
          annotations.set(event.annotation.id, event.annotation);
        }
        return;
      case "updated": {
        const known = annotations.get(event.annotation.id);
        // Versions only grow: an older summary arriving late changes nothing.
        if (known !== undefined && event.annotation.version > known.version) {
          annotations.set(known.id, { ...known, ...event.annotation });
        }
        return;
      }
      case "deleted":
        annotations.delete(event.annotationId);
        return;
      case "comment": {
        const { comment } = event;
        const known = annotations.get(comment.annotationId);
        if (known === undefined) return;
        const current = known.comments.find(({ id }) => id === comment.id);
        // A deleted comment stays deleted.
        if (current?.deleted === true && !comment.deleted) return;
        annotations.set(known.id, withComment(known, comment));
        return;
      }
    }
  }

  private show(): void {
    const annotations = [...this.annotations.values()].sort((a, b) => a.number - b.number);
    this.view = { status: this.status, annotations };
    for (const listener of this.listeners) listener();
  }
}

/** Refusals: the chart or the session is no longer the caller's, so nothing may stay shown. */
const REFUSED = new Set([401, 403, 404]);

/** One authorized read of the chart's annotations. */
export async function loadAnnotations(chartId: string): Promise<AnnotationsAnswer> {
  const { status, body } = await getJson(`/api/charts/${encodeURIComponent(chartId)}/annotations`);
  if (REFUSED.has(status)) return { ok: true, annotations: [] };
  const parsed = annotationListResponseSchema.safeParse(body);
  return status === 200 && parsed.success
    ? { ok: true, annotations: parsed.data.annotations }
    : { ok: false };
}

/** What a refused change says, in plain words. */
export const ANNOTATION_ERRORS: Record<AnnotationErrorCode | "offline" | "timeout", string> = {
  invalid: "Write a comment of up to 2,000 characters.",
  not_found: "This comment is no longer there.",
  forbidden: "You can’t change this comment.",
  limit_reached: "This chart or thread has reached its limit of comments.",
  rate_limited: "Too many comments at once. Wait a moment, then try again.",
  unauthenticated: "Your session has ended. Sign in again to comment.",
  unavailable: "The comment could not be saved. Try again.",
  offline: "You’re offline. Try again when the connection is back.",
  timeout: "The comment could not be saved. Check your connection and try again.",
};

/** How long a change waits for the server's answer. */
const ACK_TIMEOUT_MS = 10_000;

/** The changes a person can make; each gives the message to show, or null once it is saved. */
export interface AnnotationActions {
  create(anchor: AnnotationAnchor, body: string): Promise<{ error: string } | { id: string }>;
  setStatus(annotationId: string, status: AnnotationStatus): Promise<string | null>;
  remove(annotationId: string): Promise<string | null>;
  reply(annotationId: string, body: string): Promise<string | null>;
  edit(commentId: string, body: string): Promise<string | null>;
  removeComment(commentId: string): Promise<string | null>;
}

/** Sends an event and waits for its ack; the error text, or the ack's result. */
function send<T>(
  socket: Socket,
  event: string,
  payload: object,
): Promise<{ ok: false; error: string } | ({ ok: true } & T)> {
  if (!socket.connected) return Promise.resolve({ ok: false, error: ANNOTATION_ERRORS.offline });
  return new Promise((resolve) => {
    socket
      .timeout(ACK_TIMEOUT_MS)
      .emit(event, payload, (err: Error | null, ack: AnnotationAck<T>) => {
        if (err !== null) resolve({ ok: false, error: ANNOTATION_ERRORS.timeout });
        else if (!ack.ok) {
          resolve({
            ok: false,
            error: ANNOTATION_ERRORS[ack.code] ?? ANNOTATION_ERRORS.unavailable,
          });
        } else resolve(ack);
      });
  });
}

export function annotationActions(socket: Socket, chartId: string): AnnotationActions {
  const done = async (pending: Promise<{ ok: boolean; error?: string }>) => {
    const result = await pending;
    return result.ok ? null : (result.error ?? ANNOTATION_ERRORS.unavailable);
  };
  return {
    async create(anchor, body) {
      const result = await send<{ annotation: Annotation }>(socket, "annotation:create", {
        chartId,
        anchor,
        body,
      });
      return result.ok ? { id: result.annotation.id } : { error: result.error };
    },
    setStatus: (annotationId, status) =>
      done(send(socket, "annotation:update", { annotationId, status })),
    remove: (annotationId) => done(send(socket, "annotation:delete", { annotationId })),
    reply: (annotationId, body) => done(send(socket, "comment:create", { annotationId, body })),
    edit: (commentId, body) => done(send(socket, "comment:update", { commentId, body })),
    removeComment: (commentId) => done(send(socket, "comment:delete", { commentId })),
  };
}

/** The events of the chart's room the store applies, parsed; null for anything else. */
export function annotationEvent(
  name: string,
  payload: unknown,
  chartId: string,
): AnnotationEvent | null {
  switch (name) {
    case "annotation:created": {
      const parsed = annotationCreatedPayloadSchema.safeParse(payload);
      return parsed.success && parsed.data.annotation.chartId === chartId
        ? { kind: "created", annotation: parsed.data.annotation }
        : null;
    }
    case "annotation:updated": {
      const parsed = annotationUpdatedPayloadSchema.safeParse(payload);
      return parsed.success && parsed.data.annotation.chartId === chartId
        ? { kind: "updated", annotation: parsed.data.annotation }
        : null;
    }
    case "annotation:deleted": {
      const parsed = annotationDeletedPayloadSchema.safeParse(payload);
      return parsed.success && parsed.data.chartId === chartId
        ? { kind: "deleted", annotationId: parsed.data.annotationId }
        : null;
    }
    case "comment:created":
    case "comment:updated":
    case "comment:deleted": {
      const parsed = commentPayloadSchema.safeParse(payload);
      return parsed.success && parsed.data.chartId === chartId
        ? { kind: "comment", comment: parsed.data.comment }
        : null;
    }
    default:
      return null;
  }
}

const EVENTS = [
  "annotation:created",
  "annotation:updated",
  "annotation:deleted",
  "comment:created",
  "comment:updated",
  "comment:deleted",
] as const;

/** The open chart's annotations, kept current, and the changes its viewer can send. */
export function useAnnotations(
  socket: Socket | null,
  chartId: string,
): { view: AnnotationsView; actions: AnnotationActions | null } {
  const store = useMemo(() => new AnnotationStore(() => loadAnnotations(chartId)), [chartId]);
  useEffect(() => {
    if (socket === null) return;
    const handlers = EVENTS.map((name) => {
      const handler = (payload: unknown) => {
        const event = annotationEvent(name, payload, chartId);
        if (event !== null) store.apply(event);
      };
      socket.on(name, handler);
      return [name, handler] as const;
    });
    // The chart was joined (again): it is in its room from here on.
    const onJoined = (payload: { chartId?: unknown }) => {
      if (payload.chartId === chartId) store.reload();
    };
    socket.on("chart:snapshot", onJoined);
    socket.on("chart:replay", onJoined);
    return () => {
      store.stop();
      for (const [name, handler] of handlers) socket.off(name, handler);
      socket.off("chart:snapshot", onJoined);
      socket.off("chart:replay", onJoined);
    };
  }, [socket, store, chartId]);
  const view = useSyncExternalStore(store.subscribe, store.getView);
  const actions = useMemo(
    () => (socket === null ? null : annotationActions(socket, chartId)),
    [socket, chartId],
  );
  return { view, actions };
}
