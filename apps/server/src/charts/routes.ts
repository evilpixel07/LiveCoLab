import { randomUUID } from "node:crypto";
import {
  DEFAULT_CHART_TITLE,
  SAMPLE_DATA,
  SAMPLE_DATASET_NAME,
  can,
  chartCreateBodySchema,
  effectiveChartLevel,
  type UserPrincipal,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { fieldErrors } from "../auth/routes.js";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { permissionGuard, workspaceLoader } from "../permissions/guard.js";
import { chartLoader, chartOverrides } from "./access.js";

export interface ChartRoutesOptions {
  db: Db;
}

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;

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

/** The Sample data as a dataset with new stable column and row IDs. */
function sampleDataset() {
  const month = randomUUID();
  const visits = randomUUID();
  return {
    columns: [
      { id: month, name: "Month", type: "string" },
      { id: visits, name: "Visits", type: "number" },
    ],
    rows: SAMPLE_DATA.map((row, index) => ({
      rowId: randomUUID(),
      position: positionKey(index),
      data: { [month]: row.month, [visits]: row.visits },
    })),
    /** A bar chart of Visits by Month. The full config schema replaces this shape later. */
    config: { xColumnId: month, yColumnIds: [visits] },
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

    // Creates a bar chart bound to a new dataset holding the Sample data, in one transaction.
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
        const sample = sampleDataset();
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
          if (!can(principal, "chart.create", resource)) return null;
          const dataset = await tx.dataset.create({
            data: {
              workspaceId,
              name: SAMPLE_DATASET_NAME,
              columns: sample.columns,
              rows: { create: sample.rows },
            },
            select: { id: true },
          });
          return tx.chart.create({
            data: {
              workspaceId,
              datasetId: dataset.id,
              title: parsed.data.title ?? DEFAULT_CHART_TITLE,
              type: parsed.data.type,
              config: sample.config,
            },
            select: summarySelect,
          });
        });
        if (chart === null) return reply.code(403).send(FORBIDDEN);
        return reply.code(201).send({ chart });
      },
    );

    // The chart snapshot: config and revision, the dataset's revision, columns, and rows in
    // order, and the caller's level. Read in one repeatable-read transaction so the parts match.
    app.get("/charts/:id", { preHandler: viewChart.preHandler }, async (request, reply) => {
      const { membership, resource } = viewChart.access(request);
      const snapshot = await db.$transaction(
        async (tx) => {
          const chart = await tx.chart.findUnique({
            where: { id: resource.chartId },
            select: {
              id: true,
              workspaceId: true,
              title: true,
              type: true,
              config: true,
              revision: true,
              updatedAt: true,
              dataset: { select: { id: true, name: true, revision: true, columns: true } },
            },
          });
          if (chart === null) return null;
          const rows = await tx.datasetRow.findMany({
            where: { datasetId: chart.dataset.id },
            orderBy: [{ position: "asc" }, { rowId: "asc" }],
            select: { rowId: true, data: true },
          });
          return { chart, rows };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      // Deleted between the guard and this read.
      if (snapshot === null) return reply.code(404).send(NOT_FOUND);
      const { chart, rows } = snapshot;
      return {
        chart: {
          id: chart.id,
          workspaceId: chart.workspaceId,
          title: chart.title,
          type: chart.type,
          dataset: { id: chart.dataset.id, name: chart.dataset.name },
          updatedAt: chart.updatedAt,
        },
        config: chart.config,
        revision: chart.revision,
        datasetRevision: chart.dataset.revision,
        columns: chart.dataset.columns,
        rows: rows.map((row) => ({ id: row.rowId, data: row.data })),
        level: effectiveChartLevel(membership, resource, resource.override),
      };
    });
  };
}
