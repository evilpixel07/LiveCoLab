import { randomBytes } from "node:crypto";
import argon2 from "argon2";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { RateLimit } from "../auth/routes.js";
import { requestSession } from "../auth/session.js";
import type { Db } from "../db.js";
import { createDemo, deleteExpiredGuests } from "./model.js";

/** New demos per client IP (PROPOSAL). */
export const DEMO_RATE_LIMIT: RateLimit = { max: 10, timeWindowMs: 60 * 60 * 1000 };

/** How often expired guests are looked for (PROPOSAL). */
const DEMO_SWEEP_MS = 10 * 60 * 1000;

const emptyBodySchema = z.strictObject({}).optional();

export interface DemoRoutesOptions {
  db: Db;
  startSession: (reply: FastifyReply, token: string, expiresAt: Date) => void;
}

/** `POST /api/demo`: a guest account with a demo workspace of its own, signed in (PRD D74). */
export function demoRoutes({ db, startSession }: DemoRoutesOptions) {
  return async function demoPlugin(app: FastifyInstance): Promise<void> {
    // The hash of a password nobody knows.
    const unusableHash = await argon2.hash(randomBytes(32).toString("base64url"), {
      type: argon2.argon2id,
    });

    let sweeping: Promise<void> | null = null;
    function sweep(): Promise<void> {
      sweeping ??= deleteExpiredGuests(app, db)
        .then((deleted) => {
          if (deleted > 0) app.log.info({ deleted }, "expired demos deleted");
        })
        .catch((err: unknown) => app.log.error({ err }, "deleting expired demos failed"))
        .finally(() => {
          sweeping = null;
        });
      return sweeping;
    }
    const timer = setInterval(() => void sweep(), DEMO_SWEEP_MS);
    timer.unref();
    app.addHook("onClose", async () => {
      clearInterval(timer);
      await sweeping;
    });

    app.post(
      "/",
      {
        config: {
          access: "public",
          rateLimit: { max: DEMO_RATE_LIMIT.max, timeWindow: DEMO_RATE_LIMIT.timeWindowMs },
        },
      },
      async (request, reply) => {
        if (!emptyBodySchema.safeParse(request.body).success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: { _: "Unexpected fields." } });
        }
        // It would sign them out of their own account.
        if ((await requestSession(db, request)) !== null) {
          return reply.code(409).send({ error: "signed_in" });
        }
        // The server may have slept past the timer.
        await sweep();
        const demo = await createDemo(db, unusableHash);
        if (demo === null) return reply.code(503).send({ error: "demo_full" });
        startSession(reply, demo.session.token, demo.session.data.expiresAt);
        const { user, workspaceId, chartId } = demo;
        return reply.code(201).send({ user, workspaceId, chartId });
      },
    );
  };
}
