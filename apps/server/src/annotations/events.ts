import {
  annotationCreatePayloadSchema,
  annotationDeletePayloadSchema,
  annotationUpdatePayloadSchema,
  commentCreatePayloadSchema,
  commentDeletePayloadSchema,
  commentUpdatePayloadSchema,
  type AnnotationAck,
} from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import type { z } from "zod";
import type { ActiveSession } from "../auth/session.js";
import type { InFlight } from "../ops/in-flight.js";
import type { UserLimit } from "../ops/shared-limits.js";
import { replier } from "../socket/chart-room.js";
import type { ClientToServerEvents, RealtimeSocket } from "../socket/server.js";
import {
  AnnotationRefused,
  createAnnotation,
  createComment,
  deleteAnnotation,
  deleteComment,
  editComment,
  setAnnotationStatus,
  type AnnotationDeps,
} from "./model.js";

export interface AnnotationEventDeps extends AnnotationDeps {
  log: FastifyBaseLogger;
  /** The user's token bucket for annotation and comment events (`ANNOTATION_RATE_LIMIT`). */
  allowUser: UserLimit;
  currentSession: (socket: RealtimeSocket) => Promise<ActiveSession | null>;
  endSession: (socket: RealtimeSocket) => void;
  inFlight: InFlight;
}

/**
 * `annotation:create`, `annotation:update`, `annotation:delete`, `comment:create`,
 * `comment:update`, and `comment:delete` (ARCHITECTURE.md section 10). Each re-checks the
 * session, draws from the user's bucket, validates its payload, and calls the same function as
 * its HTTP route, which checks the permission against stored records inside the transaction.
 * The ack carries the result; the chart's room gets the matching event after commit.
 */
export function registerAnnotationHandlers(socket: RealtimeSocket, deps: AnnotationEventDeps) {
  const { log, allowUser, currentSession, endSession, inFlight } = deps;

  function handle<S extends z.ZodType, R extends object>(
    event: keyof ClientToServerEvents,
    schema: S,
    run: (userId: string, payload: z.infer<S>) => Promise<R>,
  ) {
    socket.on(event, (payload: unknown, ack: unknown) => {
      const reply = replier<AnnotationAck<R>>(ack);
      const handled = (async (): Promise<AnnotationAck<R>> => {
        const session = await currentSession(socket);
        if (session === null) {
          endSession(socket);
          return { ok: false, code: "unauthenticated" };
        }
        const userId = session.user.id;
        if (!(await allowUser(userId))) return { ok: false, code: "rate_limited" };
        const parsed = schema.safeParse(payload);
        if (!parsed.success) return { ok: false, code: "invalid" };
        return { ok: true, ...(await run(userId, parsed.data)) };
      })().then(reply, (err: unknown) => {
        if (err instanceof AnnotationRefused) {
          reply({ ok: false, code: err.code });
          return;
        }
        log.error({ err, event }, "annotation event failed");
        reply({ ok: false, code: "unavailable" });
      });
      // A shutdown waits for it, so an event received before the shutdown is committed and acked.
      inFlight.track(handled);
    });
  }

  handle(
    "annotation:create",
    annotationCreatePayloadSchema,
    async (userId, { chartId, ...input }) => ({
      annotation: await createAnnotation(deps, userId, chartId, input),
    }),
  );
  handle("annotation:update", annotationUpdatePayloadSchema, async (userId, payload) => ({
    annotation: await setAnnotationStatus(deps, userId, payload.annotationId, payload.status),
  }));
  handle("annotation:delete", annotationDeletePayloadSchema, async (userId, payload) => {
    await deleteAnnotation(deps, userId, payload.annotationId);
    return {};
  });
  handle("comment:create", commentCreatePayloadSchema, async (userId, payload) => ({
    comment: await createComment(deps, userId, payload.annotationId, payload.body),
  }));
  handle("comment:update", commentUpdatePayloadSchema, async (userId, payload) => ({
    comment: await editComment(deps, userId, payload.commentId, payload.body),
  }));
  handle("comment:delete", commentDeletePayloadSchema, async (userId, payload) => ({
    comment: await deleteComment(deps, userId, payload.commentId),
  }));
}
