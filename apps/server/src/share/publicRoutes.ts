import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { RateLimit } from "../auth/routes.js";
import { requestSession } from "../auth/session.js";
import type { Db } from "../db.js";
import { openShareLink, readSharedChart, type LinkRefusal } from "./view.js";

/** Openings of shared charts per client IP, over HTTP and by socket each (PROPOSAL, PRD D62). */
export const SHARED_VIEW_RATE_LIMIT: RateLimit = { max: 60, timeWindowMs: 60 * 1000 };

const paramsSchema = z.object({ token: z.string() });

const STATUS: Record<LinkRefusal, number> = { gone: 404, unauthenticated: 401, forbidden: 403 };

/**
 * `GET /api/public/:token/chart`: the chart a share link or embed is for. The token is the
 * permission, checked with `can()` in `openShareLink`; a members link also needs a session.
 */
export function publicChartRoutes({ db, rateLimit }: { db: Db; rateLimit: RateLimit }) {
  return async function publicChartPlugin(app: FastifyInstance): Promise<void> {
    app.get(
      "/public/:token/chart",
      {
        config: {
          access: "public",
          rateLimit: { max: rateLimit.max, timeWindow: rateLimit.timeWindowMs },
        },
      },
      async (request, reply) => {
        void reply.header("cache-control", "no-store");
        const { token } = paramsSchema.parse(request.params);
        const opened = await openShareLink(
          db,
          token,
          async () => (await requestSession(db, request))?.user.id ?? null,
        );
        if (typeof opened === "string") return reply.code(STATUS[opened]).send({ error: opened });
        const chart = await readSharedChart(db, app.outputCache, opened.chart);
        if (chart === null) return reply.code(404).send({ error: "gone" });
        // Only a member learns where the chart is in the app.
        const { workspaceId, chartId } = opened.chart;
        return { chart, app: opened.userId === null ? null : { workspaceId, chartId } };
      },
    );
  };
}
