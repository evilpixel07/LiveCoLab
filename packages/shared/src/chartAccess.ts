import { z } from "zod";

// Per-chart access (AUTH-05, ARCHITECTURE.md section 6.1): the restricted flag and per-member
// overrides that an admin sets with `GET` and `PUT /api/charts/:id/access`.

/** The levels an override can grant. Admins always manage a chart, so they never need one. */
export const CHART_OVERRIDE_LEVELS = ["view", "edit"] as const;

/** Most overrides on one chart (PROPOSAL, PRD D32). */
export const MAX_CHART_OVERRIDES = 500;

export const chartOverrideSchema = z.strictObject({
  userId: z.uuid({ error: "Choose a member of this workspace." }),
  level: z.enum(CHART_OVERRIDE_LEVELS, { error: "Choose view or edit." }),
});

/**
 * Body of `PUT /api/charts/:id/access`: the whole access state, which replaces the stored one.
 * Members left out of `overrides` lose theirs. At most one override per member.
 */
export const chartAccessBodySchema = z.strictObject({
  restricted: z.boolean({ error: "Choose whether the chart is restricted." }),
  overrides: z
    .array(chartOverrideSchema)
    .max(MAX_CHART_OVERRIDES, {
      error: `Give at most ${MAX_CHART_OVERRIDES} members their own access.`,
    })
    .refine((list) => new Set(list.map((item) => item.userId)).size === list.length, {
      error: "Give each member one level.",
    }),
});

export type ChartAccessBody = z.infer<typeof chartAccessBodySchema>;

/** Response of `GET` and `PUT /api/charts/:id/access`. */
export const chartAccessResponseSchema = z.object({
  access: z.object({
    chartId: z.string(),
    restricted: z.boolean(),
    /**
     * The bound dataset, which restriction does not cover (D9): the access panel names it in
     * its notice that the data stays visible to every workspace member.
     */
    dataset: z.object({ id: z.string(), name: z.string() }),
    /** Overrides of current members, by display name. */
    overrides: z.array(
      z.object({
        userId: z.string(),
        displayName: z.string(),
        level: z.enum(CHART_OVERRIDE_LEVELS),
      }),
    ),
  }),
});

export type ChartAccessResponse = z.infer<typeof chartAccessResponseSchema>;
