import { chartAccessBodySchema, type ChartAccessResponse } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { fieldErrors } from "../auth/routes.js";
import type { Db, DbClient } from "../db.js";
import { authorize, permissionGuard } from "../permissions/guard.js";
import { chartLoader } from "./access.js";

export interface ChartAccessRoutesOptions {
  db: Db;
}

/**
 * A refused access change. Thrown inside the transaction, so nothing it already wrote (the
 * restricted flag) commits.
 */
class AccessRefused extends Error {
  constructor(
    readonly status: 400 | 403 | 404,
    readonly body: object,
  ) {
    super("access change refused");
  }
}

const FORBIDDEN = new AccessRefused(403, { error: "forbidden" });
const NOT_FOUND = new AccessRefused(404, { error: "not_found" });

/** Why a listed member cannot have an override. */
function overrideProblem(message: string): AccessRefused {
  return new AccessRefused(400, { error: "invalid_input", fields: { overrides: message } });
}

/**
 * The chart's access state: its restricted flag, its bound dataset (which restriction does not
 * cover, D9), and the overrides of current members. An override of someone who has since left
 * the workspace grants nothing (`can()` needs a membership) and is not shown; the next `PUT`
 * drops it.
 */
async function readAccess(db: DbClient, chartId: string): Promise<ChartAccessResponse["access"]> {
  const chart = await db.chart.findUniqueOrThrow({
    where: { id: chartId },
    select: {
      id: true,
      workspaceId: true,
      restricted: true,
      dataset: { select: { id: true, name: true } },
    },
  });
  const overrides = await db.chartAccess.findMany({
    where: { chartId, user: { memberships: { some: { workspaceId: chart.workspaceId } } } },
    orderBy: [{ user: { displayName: "asc" } }, { userId: "asc" }],
    select: { userId: true, level: true, user: { select: { displayName: true } } },
  });
  return {
    chartId: chart.id,
    restricted: chart.restricted,
    dataset: chart.dataset,
    overrides: overrides.map((row) => ({
      userId: row.userId,
      displayName: row.user.displayName,
      level: row.level,
    })),
  };
}

/**
 * Per-chart access (AUTH-05): `GET` and `PUT /api/charts/:id/access`, for admins only
 * (`chart.manageAccess`). `PUT` replaces the restricted flag and the whole override list in one
 * transaction; after it commits, connected sockets on the chart are re-checked, so a member who
 * lost view is removed at once and one whose level changed is told (PRD D21).
 */
export function chartAccessRoutes({ db }: ChartAccessRoutesOptions) {
  const readGuard = permissionGuard(db, "chart.manageAccess", chartLoader(db));
  const writeGuard = permissionGuard(db, "chart.manageAccess", chartLoader(db));

  return async function chartAccessPlugin(app: FastifyInstance): Promise<void> {
    app.get("/charts/:id/access", { preHandler: readGuard.preHandler }, async (request) => {
      const { resource } = readGuard.access(request);
      return { access: await readAccess(db, resource.chartId) };
    });

    app.put("/charts/:id/access", { preHandler: writeGuard.preHandler }, async (request, reply) => {
      const { session, resource } = writeGuard.access(request);
      const parsed = chartAccessBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      const { restricted, overrides } = parsed.data;
      const { chartId, workspaceId } = resource;
      try {
        await db.$transaction(async (tx) => {
          // Locks the chart row, so concurrent changes to its access apply one after the other.
          // A raw update, so changing who may see a chart does not move it up the overview.
          const locked = await tx.$executeRaw`
            UPDATE "charts" SET "restricted" = ${restricted} WHERE "id" = ${chartId}::uuid`;
          if (locked === 0) throw NOT_FOUND;
          // Checked again under the lock, so an admin demoted after the guard's check cannot
          // change access.
          const allowed = await authorize(tx, session.user.id, "chart.manageAccess", resource);
          if (!allowed.ok) throw FORBIDDEN;
          const userIds = overrides.map((item) => item.userId);
          const members = await tx.membership.findMany({
            where: { workspaceId, userId: { in: userIds } },
            select: { role: true },
          });
          if (members.length !== userIds.length) {
            throw overrideProblem("Give access only to members of this workspace.");
          }
          if (members.some((member) => member.role === "admin")) {
            throw overrideProblem("Admins always have full access to every chart.");
          }
          await tx.chartAccess.deleteMany({ where: { chartId } });
          await tx.chartAccess.createMany({
            data: overrides.map((item) => ({ chartId, userId: item.userId, level: item.level })),
          });
        });
      } catch (err) {
        if (err instanceof AccessRefused) return reply.code(err.status).send(err.body);
        throw err;
      }
      // After the commit: everyone on the chart is re-checked against the stored records.
      await app.realtime.recomputeChartAccess({ chartId });
      return { access: await readAccess(db, chartId) };
    });
  };
}
