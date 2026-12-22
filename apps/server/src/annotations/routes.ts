import {
  annotationCreateBodySchema,
  annotationUpdateBodySchema,
  commentBodyInputSchema,
  type AnnotationErrorCode,
  type AuthoredResource,
} from "@livecolab/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import { chartLoader, loadChartResource } from "../charts/access.js";
import type { Db } from "../db.js";
import { permissionGuard, type ResourceLoader } from "../permissions/guard.js";
import {
  AnnotationRefused,
  createAnnotation,
  createComment,
  deleteAnnotation,
  deleteComment,
  editComment,
  listAnnotations,
  setAnnotationStatus,
  type AnnotationDeps,
} from "./model.js";

// Annotation and comment routes (ARCHITECTURE.md section 9). The guard checks the action against
// the stored chart, annotation, or comment the URL names; the model checks it again inside the
// change's transaction, which is the check that counts. The socket events do the same.

const idParamsSchema = z.strictObject({ id: z.uuid() });

const STATUS: Record<AnnotationErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  forbidden: 403,
  limit_reached: 409,
  rate_limited: 429,
  unauthenticated: 401,
  unavailable: 503,
};

/** Loads the annotation or comment named by `:id`, with its stored chart and author. */
function authoredLoader(db: Db, kind: AuthoredResource["kind"]): ResourceLoader<AuthoredResource> {
  return async (request, caller) => {
    const params = idParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const { id } = params.data;
    const found =
      kind === "annotation"
        ? await db.annotation.findUnique({
            where: { id },
            select: { chartId: true, authorId: true },
          })
        : await db.comment
            .findFirst({
              where: { id, deletedAt: null },
              select: { authorId: true, annotation: { select: { chartId: true } } },
            })
            .then((c) =>
              c === null ? null : { chartId: c.annotation.chartId, authorId: c.authorId },
            );
    if (found === null) return null;
    const chart = await loadChartResource(db, found.chartId, caller.user.id);
    return chart === null ? null : { kind, chart, authorId: found.authorId };
  };
}

/** Sends a refusal from the model, or rethrows anything else. */
function refused(reply: FastifyReply, err: unknown) {
  if (err instanceof AnnotationRefused) {
    const error = err.code === "invalid" ? "invalid_input" : err.code;
    return reply.code(STATUS[err.code]).send({ error });
  }
  throw err;
}

export function annotationRoutes({ db }: { db: Db }) {
  const loadAnnotation = authoredLoader(db, "annotation");
  const loadComment = authoredLoader(db, "comment");
  const viewChart = permissionGuard(db, "chart.view", chartLoader(db));
  const annotate = permissionGuard(db, "annotation.create", chartLoader(db));
  const resolve = permissionGuard(db, "annotation.resolve", loadAnnotation);
  const reply = permissionGuard(db, "comment.create", loadAnnotation);
  const edit = permissionGuard(db, "comment.editOwn", loadComment);
  const remove = permissionGuard(db, "comment.deleteOwn", loadComment);

  return async function annotationPlugin(app: FastifyInstance): Promise<void> {
    const deps: AnnotationDeps = { db, io: app.io, delivery: app.delivery };

    // Every annotation of the chart with its thread, by number. Signed-in members who may view
    // the chart only: the token routes for links and embeds never serve annotations (A4).
    app.get("/charts/:id/annotations", { preHandler: viewChart.preHandler }, async (request) => {
      const { resource } = viewChart.access(request);
      return { annotations: await listAnnotations(db, resource.chartId) };
    });

    app.post(
      "/charts/:id/annotations",
      { preHandler: annotate.preHandler },
      async (request, res) => {
        const { session, resource } = annotate.access(request);
        const parsed = annotationCreateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return res.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        try {
          const annotation = await createAnnotation(
            deps,
            session.user.id,
            resource.chartId,
            parsed.data,
          );
          return await res.code(201).send({ annotation });
        } catch (err) {
          return refused(res, err);
        }
      },
    );

    app.patch("/annotations/:id", { preHandler: resolve.preHandler }, async (request, res) => {
      const { session } = resolve.access(request);
      const parsed = annotationUpdateBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return res.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      const { id } = idParamsSchema.parse(request.params);
      try {
        return {
          annotation: await setAnnotationStatus(deps, session.user.id, id, parsed.data.status),
        };
      } catch (err) {
        return refused(res, err);
      }
    });

    app.delete("/annotations/:id", { preHandler: resolve.preHandler }, async (request, res) => {
      const { session } = resolve.access(request);
      const { id } = idParamsSchema.parse(request.params);
      try {
        await deleteAnnotation(deps, session.user.id, id);
        return await res.code(204).send();
      } catch (err) {
        return refused(res, err);
      }
    });

    app.post(
      "/annotations/:id/comments",
      { preHandler: reply.preHandler },
      async (request, res) => {
        const { session } = reply.access(request);
        const parsed = commentBodyInputSchema.safeParse(request.body);
        if (!parsed.success) {
          return res.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const { id } = idParamsSchema.parse(request.params);
        try {
          const comment = await createComment(deps, session.user.id, id, parsed.data.body);
          return await res.code(201).send({ comment });
        } catch (err) {
          return refused(res, err);
        }
      },
    );

    app.patch("/comments/:id", { preHandler: edit.preHandler }, async (request, res) => {
      const { session } = edit.access(request);
      const parsed = commentBodyInputSchema.safeParse(request.body);
      if (!parsed.success) {
        return res.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      const { id } = idParamsSchema.parse(request.params);
      try {
        return { comment: await editComment(deps, session.user.id, id, parsed.data.body) };
      } catch (err) {
        return refused(res, err);
      }
    });

    app.delete("/comments/:id", { preHandler: remove.preHandler }, async (request, res) => {
      const { session } = remove.access(request);
      const { id } = idParamsSchema.parse(request.params);
      try {
        return { comment: await deleteComment(deps, session.user.id, id) };
      } catch (err) {
        return refused(res, err);
      }
    });
  };
}
