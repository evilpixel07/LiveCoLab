import {
  versionListQuerySchema,
  versionRestoreBodySchema,
  versionSaveBodySchema,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import { chartLoader } from "../charts/access.js";
import type { Db } from "../db.js";
import { permissionGuard } from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { sendVersionsCreated } from "./checkpoints.js";
import { listVersions, readVersion, saveNamedVersion } from "./history.js";
import { readRestorePlan, restoreVersion } from "./restore.js";

const NOT_FOUND = { error: "not_found" } as const;

const versionParamsSchema = z.object({
  n: z.coerce.number().int().min(1).max(2_147_483_647),
});

/**
 * Version history (ARCHITECTURE.md section 9): the list and a read-only preview for everyone who
 * may view the chart, and named versions and restores for its editors. Previewing tells nobody.
 */
export function versionRoutes({ db }: { db: Db }) {
  const view = permissionGuard(db, "chart.view", chartLoader(db));
  const save = permissionGuard(db, "version.saveNamed", chartLoader(db));
  const restore = permissionGuard(db, "version.restore", chartLoader(db));

  return async function versionPlugin(app: FastifyInstance): Promise<void> {
    app.get("/charts/:id/versions", { preHandler: view.preHandler }, async (request, reply) => {
      const { resource } = view.access(request);
      const query = versionListQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(query.error) });
      }
      return { versions: await listVersions(db, resource.chartId, query.data.before) };
    });

    app.get("/charts/:id/versions/:n", { preHandler: view.preHandler }, async (request, reply) => {
      const { session, resource } = view.access(request);
      const params = versionParamsSchema.safeParse(request.params);
      const version = params.success
        ? await readVersion(db, app.outputCache, resource, params.data.n, session.user.id)
        : null;
      return version ?? reply.code(404).send(NOT_FOUND);
    });

    app.post("/charts/:id/versions", { preHandler: save.preHandler }, async (request, reply) => {
      const { session, resource } = save.access(request);
      const body = versionSaveBodySchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(body.error) });
      }
      try {
        const { chartId } = resource;
        const saved = await saveNamedVersion(db, chartId, session.user.id, body.data.label);
        sendVersionsCreated(app.io, [saved.created]);
        return await reply.code(201).send({ version: saved.entry });
      } catch (err) {
        if (err instanceof Refused) return reply.code(err.status).send(err.body);
        throw err;
      }
    });

    const RESTORE = "/charts/:id/versions/:n/restore";
    app.get(RESTORE, { preHandler: restore.preHandler }, async (request, reply) => {
      const { session, resource } = restore.access(request);
      const params = versionParamsSchema.safeParse(request.params);
      const plan = params.success
        ? await readRestorePlan(db, resource, params.data.n, session.user.id)
        : null;
      return plan ?? reply.code(404).send(NOT_FOUND);
    });

    app.post(RESTORE, { preHandler: restore.preHandler }, async (request, reply) => {
      const { session, resource } = restore.access(request);
      const params = versionParamsSchema.safeParse(request.params);
      if (!params.success) return reply.code(404).send(NOT_FOUND);
      const body = versionRestoreBodySchema.safeParse(request.body ?? {});
      if (!body.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(body.error) });
      }
      try {
        const deps = { db, io: app.io, delivery: app.delivery };
        const version = await restoreVersion(deps, resource.chartId, params.data.n, session.user);
        return { version };
      } catch (err) {
        if (err instanceof Refused) return reply.code(err.status).send(err.body);
        throw err;
      }
    });
  };
}
