import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ANY_ORIGIN, shareTokenSchema, siteOrigin } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db.js";
import { hashShareToken } from "./model.js";

const NOBODY = "frame-ancestors 'none'";

/**
 * The CSP directive for an embed's stored sites. They were validated when saved and are again
 * here, since the text goes into a header: anything else is left out, and no site means nobody.
 */
export function frameAncestors(origins: readonly string[]): string {
  if (origins.length === 1 && origins[0] === ANY_ORIGIN) return `frame-ancestors ${ANY_ORIGIN}`;
  const sites = origins.filter((origin) => siteOrigin(origin) === origin);
  return sites.length === 0 ? NOBODY : `frame-ancestors ${sites.join(" ")}`;
}

const paramsSchema = z.object({ token: z.string() });

/**
 * `GET /embed/:token`: the web app's page, with the only response that other sites may frame, and
 * only the embed's own (AC-COL-06-1, SEC-04). The page holds nothing about the chart; it opens it
 * with the token through `/api/public`, which checks the permission.
 */
export function embedPageRoutes({ db, webDistDir }: { db: Db; webDistDir: string | undefined }) {
  return async function embedPagePlugin(app: FastifyInstance): Promise<void> {
    app.get("/embed/:token", { config: { access: "public" } }, async (request, reply) => {
      // In development Vite serves the pages.
      if (webDistDir === undefined) return reply.callNotFound();
      const token = shareTokenSchema.safeParse(paramsSchema.parse(request.params).token);
      // A revoked or expired embed keeps its sites, so its frame can say that it is over instead
      // of the browser refusing it (AC-COL-06-3).
      const embed = token.success
        ? await db.shareLink.findFirst({
            where: { tokenHash: hashShareToken(token.data), type: "embed" },
            select: { allowedOrigins: true },
          })
        : null;
      const directive = frameAncestors(embed?.allowedOrigins ?? []);
      const policy = String(reply.getHeader("content-security-policy"));
      if (!policy.includes(NOBODY)) throw new Error("The page policy has no frame-ancestors");
      void reply.header("content-security-policy", policy.replace(NOBODY, directive));
      if (directive !== NOBODY) {
        // Older than frame-ancestors, and cannot name sites.
        void reply.removeHeader("x-frame-options");
        // A page that isolates itself (COEP) may only frame what allows it.
        void reply.header("cross-origin-resource-policy", "cross-origin");
      }
      // Never stored: a site that was removed must be refused on the next load.
      void reply.header("cache-control", "no-store").header("x-robots-tag", "noindex");
      return reply
        .type("text/html; charset=utf-8")
        .send(await readFile(join(webDistDir, "index.html")));
    });
  };
}
