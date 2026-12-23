import { z } from "zod";
import { chartTypeSchema } from "./charts.js";
import { datasetColumnSchema } from "./realtime.js";

// Share links and embeds of one chart (COL-05, COL-06, PRD D61). Only admins manage them.

export const SHARE_LINK_TYPES = ["link", "embed"] as const;
/** `public`: anyone with the link. `members`: signed-in people who may view the chart anyway. */
export const SHARE_LINK_AUDIENCES = ["public", "members"] as const;
export const SHARE_LINK_STATUSES = ["active", "revoked", "expired"] as const;

export const SHARE_LINK_NAME_MAX_LENGTH = 80;

/** How many days a link may last. A link without an expiry lasts until it is revoked. */
export const SHARE_LINK_EXPIRY_DAYS = [1, 7, 30] as const;

/** The token in a share or embed link: 32 random bytes, base64url without padding. */
export const shareTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Body of `POST /api/charts/:id/share-links`. */
export const shareLinkCreateBodySchema = z
  .strictObject({
    type: z.enum(SHARE_LINK_TYPES, { error: "Choose a link or an embed." }),
    audience: z.enum(SHARE_LINK_AUDIENCES, { error: "Choose who can open it." }),
    /** Tells links apart in the list, since their URL is shown only once. */
    name: z
      .string()
      .trim()
      .max(SHARE_LINK_NAME_MAX_LENGTH, `Use at most ${SHARE_LINK_NAME_MAX_LENGTH} characters.`)
      .transform((name) => (name === "" ? null : name))
      .nullable()
      .default(null),
    expiresInDays: z
      .literal(SHARE_LINK_EXPIRY_DAYS, { error: "Choose never, 1, 7, or 30 days." })
      .nullable()
      .default(null),
  })
  .refine(({ type, audience }) => type === "link" || audience === "public", {
    path: ["audience"],
    error: "An embed is open to anyone who sees the page it is on.",
  });

/** A link as admins see it in the list. Its token and URL are never included. */
export const shareLinkSummarySchema = z.object({
  id: z.string(),
  type: z.enum(SHARE_LINK_TYPES),
  audience: z.enum(SHARE_LINK_AUDIENCES),
  name: z.string().nullable(),
  status: z.enum(SHARE_LINK_STATUSES),
  createdAt: z.string(),
  /** Null when their account no longer exists. The link belongs to the chart and stays. */
  createdBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type ShareLinkSummary = z.infer<typeof shareLinkSummarySchema>;

/** Response of `GET /api/charts/:id/share-links`, newest first. */
export const shareLinkListResponseSchema = z.object({ links: z.array(shareLinkSummarySchema) });

/** Response of `POST /api/charts/:id/share-links`. The URL is returned only this once. */
export const shareLinkCreatedResponseSchema = z.object({
  link: shareLinkSummarySchema,
  url: z.url({ protocol: /^https?$/ }),
});

/**
 * A chart as a share link or embed shows it (SEC-03, SEC-09, PRD D62): only what drawing it
 * needs. `GET /api/public/:token/chart` returns it, and `view:chart` sends it after a change.
 */
export const sharedChartSchema = z.object({
  title: z.string(),
  type: chartTypeSchema,
  /** The settings that draw the chart; no filters and no comparison. */
  config: z.record(z.string(), z.unknown()),
  /** The plotted columns, after the dataset's steps. */
  columns: z.array(datasetColumnSchema),
  /** The rows the shared filters let through, numbered in order. */
  rows: z.array(
    z.object({
      id: z.string(),
      data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    }),
  ),
  /** The dataset's steps cannot run, so there is nothing to draw. */
  failed: z.boolean(),
  /** Shared filters hide some rows. */
  filtered: z.boolean(),
  /** Names this state of the chart, to ask only for a newer one. */
  version: z.string(),
});
export type SharedChart = z.infer<typeof sharedChartSchema>;

export const publicChartResponseSchema = z.object({
  chart: sharedChartSchema,
  /** Where the chart is in the app, for members links only. */
  app: z.object({ workspaceId: z.string(), chartId: z.string() }).nullable(),
});

/**
 * Why a viewer is refused or cut off: the link is unknown, revoked, or expired; a members link
 * needs a session; or the member may not view the chart.
 */
export const SHARE_END_REASONS = ["gone", "unauthenticated", "forbidden"] as const;
export type ShareEndReason = (typeof SHARE_END_REASONS)[number];
export const viewEndedPayloadSchema = z.object({ reason: z.enum(SHARE_END_REASONS) });
