import { randomUUID } from "node:crypto";
import {
  DEFAULT_CHART_TITLES,
  SAMPLE_CHANNEL_DATA,
  SAMPLE_DATA,
  SAMPLE_DATASET_NAME,
  can,
  chartCreateBodySchema,
  type ChartType,
  type UserPrincipal,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { fieldErrors } from "../auth/routes.js";
import type { Db } from "../db.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import { permissionGuard, workspaceLoader } from "../permissions/guard.js";
import { chartLoader, chartOverrides } from "./access.js";
import { readChartSnapshot } from "./snapshot.js";

export interface ChartRoutesOptions {
  db: Db;
}

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NO_DATASET = {
  error: "invalid_input",
  fields: { datasetId: "Choose a dataset in this workspace." },
} as const;

/** What the overview list shows for a chart. */
const summarySelect = {
  id: true,
  title: true,
  type: true,
  updatedAt: true,
  dataset: { select: { id: true, name: true } },
} as const;

/**
 * Sortable position keys with room between neighbors, so later row inserts need no renumbering
 * (PROPOSAL, PRD decisions): 000000001000, 000000002000, …
 */
function positionKey(index: number): string {
  return String((index + 1) * 1000).padStart(12, "0");
}

/** Rows with new stable row IDs and spaced position keys. */
function sampleRows(data: readonly Record<string, string | number>[]) {
  return data.map((row, index) => ({
    rowId: randomUUID(),
    position: positionKey(index),
    data: row,
  }));
}

/**
 * The Sample data that suits `type`, as a dataset with new stable column and row IDs, and a
 * config that maps it (PRD D27 and D29): Visits by Month for bar and line charts, Sign-ups
 * against Visits per month for scatter plots, and Visits by Month and Channel for heatmaps.
 */
function sampleDataset(type: ChartType) {
  const month = randomUUID();
  const visits = randomUUID();
  if (type === "heatmap") {
    const channel = randomUUID();
    return {
      columns: [
        { id: month, name: "Month", type: "string" },
        { id: channel, name: "Channel", type: "string" },
        { id: visits, name: "Visits", type: "number" },
      ],
      rows: sampleRows(
        SAMPLE_CHANNEL_DATA.map((row) => ({
          [month]: row.month,
          [channel]: row.channel,
          [visits]: row.visits,
        })),
      ),
      config: { encoding: { x: month, y: [channel], value: visits } },
    };
  }
  if (type === "scatter") {
    const signups = randomUUID();
    return {
      columns: [
        { id: month, name: "Month", type: "string" },
        { id: visits, name: "Visits", type: "number" },
        { id: signups, name: "Sign-ups", type: "number" },
      ],
      rows: sampleRows(
        SAMPLE_DATA.map((row) => ({
          [month]: row.month,
          [visits]: row.visits,
          [signups]: row.signups,
        })),
      ),
      config: { encoding: { x: visits, y: [signups] } },
    };
  }
  return {
    columns: [
      { id: month, name: "Month", type: "string" },
      { id: visits, name: "Visits", type: "number" },
    ],
    rows: sampleRows(SAMPLE_DATA.map((row) => ({ [month]: row.month, [visits]: row.visits }))),
    config: { encoding: { x: month, y: [visits] } },
  };
}

export function chartRoutes({ db }: ChartRoutesOptions) {
  const loadWorkspace = workspaceLoader(db);
  const listCharts = permissionGuard(db, "workspace.read", loadWorkspace);
  const createChart = permissionGuard(db, "chart.create", loadWorkspace);
  const viewChart = permissionGuard(db, "chart.view", chartLoader(db));

  return async function chartPlugin(app: FastifyInstance): Promise<void> {
    // The charts the caller may view, most recently updated first.
    app.get("/workspaces/:id/charts", { preHandler: listCharts.preHandler }, async (request) => {
      const { session, membership, resource } = listCharts.access(request);
      const charts = await db.chart.findMany({
        where: { workspaceId: resource.workspaceId },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        select: { ...summarySelect, workspaceId: true, restricted: true },
      });
      const overrides = await chartOverrides(
        db,
        session.user.id,
        charts.map((chart) => chart.id),
      );
      const principal: UserPrincipal = { kind: "user", userId: session.user.id, membership };
      const visible = charts.filter((chart) =>
        can(principal, "chart.view", {
          kind: "chart",
          workspaceId: chart.workspaceId,
          chartId: chart.id,
          restricted: chart.restricted,
          override: overrides.get(chart.id) ?? null,
        }),
      );
      return {
        charts: visible.map(({ id, title, type, updatedAt, dataset }) => ({
          id,
          title,
          type,
          dataset,
          updatedAt,
        })),
      };
    });

    // Creates a chart in one transaction, bound to a new dataset holding Sample data that suits
    // its type, or with `datasetId` to an existing dataset of the same workspace (PRD D31). A
    // chart on an existing dataset starts with no mappings, so the inspector asks for them.
    app.post(
      "/workspaces/:id/charts",
      { preHandler: createChart.preHandler },
      async (request, reply) => {
        const { session, resource } = createChart.access(request);
        const parsed = chartCreateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
        }
        const { workspaceId } = resource;
        const { datasetId, type, title } = parsed.data;
        const sample = sampleDataset(type);
        const chart = await db.$transaction(async (tx) => {
          // Checked again inside the transaction, so a role change that commits after the
          // guard's check cannot let a former editor create a chart.
          const stored = await tx.membership.findUnique({
            where: { workspaceId_userId: { workspaceId, userId: session.user.id } },
            select: { role: true },
          });
          const principal: UserPrincipal = {
            kind: "user",
            userId: session.user.id,
            membership: stored === null ? null : { workspaceId, role: stored.role },
          };
          if (!can(principal, "chart.create", resource)) return FORBIDDEN;
          if (datasetId !== undefined) {
            // The workspace comes from the stored dataset, never from the request alone; a
            // dataset of another workspace looks the same as one that does not exist.
            const existing = await tx.dataset.findFirst({
              where: { id: datasetId, workspaceId },
              select: { id: true, name: true },
            });
            if (existing === null) return NO_DATASET;
            return tx.chart.create({
              data: { workspaceId, datasetId, title: title ?? existing.name, type, config: {} },
              select: summarySelect,
            });
          }
          const dataset = await tx.dataset.create({
            data: {
              workspaceId,
              name: SAMPLE_DATASET_NAME,
              columns: sample.columns,
              sourceType: "sample",
              rowCount: sample.rows.length,
              rows: { create: sample.rows },
            },
            select: { id: true },
          });
          // Revision 1 is restorable from the start.
          await writeDatasetSnapshot(tx, dataset.id, "created");
          return tx.chart.create({
            data: {
              workspaceId,
              datasetId: dataset.id,
              title: title ?? DEFAULT_CHART_TITLES[type],
              type,
              config: sample.config,
            },
            select: summarySelect,
          });
        });
        if (chart === FORBIDDEN) return reply.code(403).send(FORBIDDEN);
        if (chart === NO_DATASET) return reply.code(400).send(NO_DATASET);
        return reply.code(201).send({ chart });
      },
    );

    // The chart snapshot: config and revision, the dataset's revision, columns, and rows in
    // order, and the caller's level (the same data `chart:snapshot` sends).
    app.get("/charts/:id", { preHandler: viewChart.preHandler }, async (request, reply) => {
      const { membership, resource } = viewChart.access(request);
      const snapshot = await readChartSnapshot(db, resource, membership);
      // Deleted between the guard and this read.
      if (snapshot === null) return reply.code(404).send(NOT_FOUND);
      return snapshot;
    });
  };
}
