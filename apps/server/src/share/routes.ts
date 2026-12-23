import {
  embedSitesBodySchema,
  embedSnippet,
  shareLinkCreateBodySchema,
  type ChartResource,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import { chartLoader, loadChartResource } from "../charts/access.js";
import type { Db } from "../db.js";
import { userTokenBuckets } from "../ops/pipeline.js";
import { permissionGuard, type ResourceLoader } from "../permissions/guard.js";
import {
  activeShareLink,
  hashShareToken,
  newShareToken,
  shareLinkSelect,
  shareLinkSummary,
} from "./model.js";

/** Most active links and embeds one chart may have (PROPOSAL, PRD D61). */
export const MAX_ACTIVE_SHARE_LINKS = 20;

/** The list has every active link and the newest revoked and expired ones, up to this many. */
export const INACTIVE_SHARE_LINK_LIST_LIMIT = 20;

/**
 * New links per admin: a burst of 30, then one every 20 seconds, as for invites (PROPOSAL, PRD
 * D61). Kept in memory per server instance.
 */
export const SHARE_LINK_CREATE_LIMIT = { burst: 30, perSecond: 1 / 20 };

const DAY_MS = 24 * 60 * 60 * 1000;

const linkParamsSchema = z.strictObject({ linkId: z.uuid() });

export interface ShareLinkRoutesOptions {
  db: Db;
  /** The app's public origin. Links start with it; the request's Host is never used. */
  appOrigin: string;
  createLimit?: { burst: number; perSecond: number };
}

/** Admins create, list, and revoke a chart's share links and embeds (AC-COL-05-1, AC-COL-06-1). */
export function shareLinkRoutes({
  db,
  appOrigin,
  createLimit = SHARE_LINK_CREATE_LIMIT,
}: ShareLinkRoutesOptions) {
  const allowCreate = userTokenBuckets(createLimit);

  /** Loads the link named by `:linkId` as its stored chart. */
  const loadLink: ResourceLoader<ChartResource & { linkId: string }> = async (request, caller) => {
    const params = linkParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const link = await db.shareLink.findUnique({
      where: { id: params.data.linkId },
      select: { id: true, chartId: true },
    });
    if (link === null) return null;
    const chart = await loadChartResource(db, link.chartId, caller.user.id);
    return chart === null ? null : { ...chart, linkId: link.id };
  };
  const manage = permissionGuard(db, "share.manage", chartLoader(db));
  const manageLink = permissionGuard(db, "share.manage", loadLink);

  return async function shareLinkPlugin(app: FastifyInstance): Promise<void> {
    // The URL with the raw token is in this response only; the database keeps the token's hash.
    app.post(
      "/charts/:id/share-links",
      { preHandler: manage.preHandler },
      async (request, reply) => {
        const { session, resource } = manage.access(request);
        const parsed = shareLinkCreateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        if (!allowCreate(session.user.id)) {
          return reply.code(429).send({
            error: "rate_limited",
            message: "You’re creating links too quickly. Wait a minute and try again.",
          });
        }
        const { type, audience, name, expiresInDays, allowedOrigins = [] } = parsed.data;
        const { chartId } = resource;
        const token = newShareToken();
        const now = new Date();
        const link = await db.$transaction(async (tx) => {
          // Locks the chart row, so links created at the same time cannot pass the cap together.
          const [chart] = await tx.$queryRaw<{ title: string }[]>`
            SELECT title FROM charts WHERE id = ${chartId}::uuid FOR NO KEY UPDATE`;
          const active = await tx.shareLink.count({ where: { chartId, ...activeShareLink(now) } });
          if (active >= MAX_ACTIVE_SHARE_LINKS) return null;
          const created = await tx.shareLink.create({
            data: {
              chartId,
              type,
              audience,
              name,
              allowedOrigins,
              tokenHash: hashShareToken(token),
              expiresAt:
                expiresInDays === null ? null : new Date(now.getTime() + expiresInDays * DAY_MS),
              createdById: session.user.id,
              createdAt: now,
            },
            select: shareLinkSelect,
          });
          return { created, title: chart?.title ?? "" };
        });
        if (link === null) {
          return reply.code(409).send({
            error: "too_many_links",
            message: `This chart has ${MAX_ACTIVE_SHARE_LINKS} active links and embeds. Revoke one before creating another.`,
          });
        }
        const url = `${appOrigin}/${type === "embed" ? "embed" : "s"}/${token}`;
        return reply.code(201).send({
          link: shareLinkSummary(link.created, now),
          url,
          snippet: type === "embed" ? embedSnippet(url, link.title) : null,
        });
      },
    );

    // Newest first: every active link, so each can be revoked, and the newest ended ones.
    app.get("/charts/:id/share-links", { preHandler: manage.preHandler }, async (request) => {
      const { chartId } = manage.access(request).resource;
      const now = new Date();
      const active = activeShareLink(now);
      const common = {
        orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
        select: shareLinkSelect,
      };
      const [working, ended] = await Promise.all([
        db.shareLink.findMany({ where: { chartId, ...active }, ...common }),
        db.shareLink.findMany({
          where: { chartId, NOT: active },
          take: INACTIVE_SHARE_LINK_LIST_LIMIT,
          ...common,
        }),
      ]);
      const links = [...working, ...ended].sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1),
      );
      return { links: links.map((link) => shareLinkSummary(link, now)) };
    });

    // Changes which sites may show an embed. Browsers ask when a page loads, so a page that
    // already shows it goes on until it is reloaded (PRD D63).
    app.patch(
      "/share-links/:linkId",
      { preHandler: manageLink.preHandler },
      async (request, reply) => {
        const { linkId } = manageLink.access(request).resource;
        const parsed = embedSitesBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const now = new Date();
        const { allowedOrigins } = parsed.data;
        const [link] = await db.shareLink.updateManyAndReturn({
          where: { id: linkId, type: "embed", ...activeShareLink(now) },
          data: { allowedOrigins },
          select: shareLinkSelect,
        });
        if (link === undefined) {
          return reply.code(409).send({
            error: "not_an_active_embed",
            message: "Only an embed that still works has sites to change.",
          });
        }
        return { link: shareLinkSummary(link, now) };
      },
    );

    // Revoking cuts off open viewers at once. Revoking again changes nothing.
    app.delete(
      "/share-links/:linkId",
      { preHandler: manageLink.preHandler },
      async (request, reply) => {
        const { linkId } = manageLink.access(request).resource;
        await db.shareLink.updateMany({
          where: { id: linkId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        app.realtime.endShareLink(linkId);
        return reply.code(204).send();
      },
    );
  };
}
