import { randomUUID } from "node:crypto";
import {
  DEFAULT_CHART_TITLES,
  SAMPLE_CHANNEL_DATA,
  SAMPLE_DATA,
  SAMPLE_DATASET_NAME,
  can,
  chartCreateBodySchema,
  chartUpdateBodySchema,
  mappingIssues,
  type DatasetColumn,
  type DatasetResource,
  type AnnotationSummary,
  type MappingIssue,
  type ChartType,
  type UserPrincipal,
  type VersionCreatedPayload,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { orphanAnnotations, sendAnnotationsUpdated } from "../annotations/model.js";
import { fieldErrors } from "../auth/routes.js";
import type { Db } from "../db.js";
import type { BeforeDatasetReplace } from "../datasets/replaceHook.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { DeliverySlot } from "../ops/ordered-delivery.js";
import { authorize, permissionGuard, workspaceLoader } from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { chartRoom } from "../socket/chart-room.js";
import { chartLoader, chartOverrides, loadChartResource } from "./access.js";
import { readChartComparison } from "./comparison.js";
import { readChartSnapshot } from "./snapshot.js";
import { positionKey } from "../datasets/rows.js";
import { sendVersionsCreated } from "../versions/checkpoints.js";
import { viewersChanged } from "../share/live.js";
import { lockDataset, markChanged, saveVersion } from "../versions/model.js";

export interface ChartRoutesOptions {
  db: Db;
  /** Called before a chart switches datasets, inside that transaction (the forced checkpoint). */
  beforeDatasetReplace: BeforeDatasetReplace;
}

const NOT_FOUND = { error: "not_found" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NO_DATASET = {
  error: "invalid_input",
  fields: { datasetId: "Choose a dataset in this workspace." },
} as const;

const SWITCHED_MEANWHILE = {
  error: "dataset_changed",
  message: "Someone else just switched this chart’s dataset. Check it and try again.",
} as const;

/** What the overview list shows for a chart. */
const summarySelect = {
  id: true,
  title: true,
  type: true,
  updatedAt: true,
  dataset: { select: { id: true, name: true } },
} as const;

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

/** Creates a chart with version 1, its starting state, by the person who made it (PRD D58). */
async function startHistory(
  tx: Prisma.TransactionClient,
  userId: string,
  data: Prisma.ChartUncheckedCreateInput,
) {
  const chart = await tx.chart.create({
    data: { ...data, versionAuthorIds: [userId] },
    select: summarySelect,
  });
  await saveVersion(tx, chart.id, "auto", { start: "created" });
  return chart;
}

export function chartRoutes({ db, beforeDatasetReplace }: ChartRoutesOptions) {
  const loadWorkspace = workspaceLoader(db);
  const listCharts = permissionGuard(db, "workspace.read", loadWorkspace);
  const createChart = permissionGuard(db, "chart.create", loadWorkspace);
  const viewChart = permissionGuard(db, "chart.view", chartLoader(db));
  const editChart = permissionGuard(db, "chart.edit", chartLoader(db));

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
            // Its first version records the data as it is now.
            await lockDataset(tx, datasetId);
            return startHistory(tx, session.user.id, {
              workspaceId,
              datasetId,
              title: title ?? existing.name,
              type,
              config: {},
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
          return startHistory(tx, session.user.id, {
            workspaceId,
            datasetId: dataset.id,
            title: title ?? DEFAULT_CHART_TITLES[type],
            type,
            config: sample.config,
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
      const snapshot = await readChartSnapshot(db, app.outputCache, resource, membership);
      // Deleted between the guard and this read.
      if (snapshot === null) return reply.code(404).send(NOT_FOUND);
      return snapshot;
    });

    // The dataset the chart compares with, if any. `chart.view` on the chart and `dataset.read` on
    // that dataset, both as stored; the client names only the chart.
    app.get("/charts/:id/comparison", { preHandler: viewChart.preHandler }, async (request) => {
      const { session, resource } = viewChart.access(request);
      const { user } = session;
      return {
        comparison: await readChartComparison(db, app.outputCache, resource, user.id),
      };
    });

    // Switches the chart to another dataset of its workspace (AC-COL-03-3). Under the chart's
    // revision row lock, `chart.edit` on the chart and `dataset.read` on the target are checked
    // against stored records, `beforeDatasetReplace` checkpoints the chart as it was, and the
    // chart's revision advances; after commit, in revision order with its operations, its room
    // gets `dataset:updated` so viewers load a full snapshot of the new data. Every setting is
    // kept; the answer lists the mappings the new dataset cannot serve, to be redone (D40).
    app.patch("/charts/:id", { preHandler: editChart.preHandler }, async (request, reply) => {
      const { session, resource } = editChart.access(request);
      const parsed = chartUpdateBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(parsed.error) });
      }
      const { datasetId } = parsed.data;
      const { chartId, workspaceId } = resource;
      const userId = session.user.id;
      const scopeKey = `chart:${chartId}`;
      const held: { slot?: DeliverySlot; ended?: boolean } = {};
      let result: {
        chart: unknown;
        datasetRevision: number | null;
        mappings: MappingIssue[];
        orphaned: AnnotationSummary[];
        versions: VersionCreatedPayload[];
      };
      try {
        result = await db.$transaction(async (tx) => {
          // The dataset it leaves first, then the chart: the order every checkpoint locks them in.
          const [leaving] = await tx.$queryRaw<{ dataset_id: string }[]>`
            SELECT c.dataset_id FROM charts AS c JOIN datasets AS d ON d.id = c.dataset_id
            WHERE c.id = ${chartId}::uuid AND c.workspace_id = ${workspaceId}::uuid
            FOR SHARE OF d`;
          const [locked] = await tx.$queryRaw<{ dataset_id: string }[]>`
            SELECT dataset_id FROM charts
            WHERE id = ${chartId}::uuid AND workspace_id = ${workspaceId}::uuid
            FOR UPDATE`;
          if (locked === undefined) throw new Refused(404, NOT_FOUND);
          const current = await loadChartResource(tx, chartId, userId);
          const access =
            current === null ? null : await authorize(tx, userId, "chart.edit", current);
          if (access === null || !access.ok) {
            throw access?.reason === "forbidden"
              ? new Refused(403, FORBIDDEN)
              : new Refused(404, NOT_FOUND);
          }
          // The workspace comes from the stored chart; another workspace's dataset is not found.
          const target = await tx.dataset.findFirst({
            where: { id: datasetId, workspaceId },
            select: { revision: true, columns: true },
          });
          if (target === null) throw new Refused(400, NO_DATASET);
          const readable: DatasetResource = { kind: "dataset", workspaceId, datasetId };
          if (!(await authorize(tx, userId, "dataset.read", readable)).ok) {
            throw new Refused(403, FORBIDDEN);
          }
          const stored = await tx.chart.findUniqueOrThrow({
            where: { id: chartId },
            select: { type: true, config: true },
          });
          const config =
            typeof stored.config === "object" &&
            stored.config !== null &&
            !Array.isArray(stored.config)
              ? stored.config
              : {};
          const mappings = mappingIssues(
            stored.type,
            config,
            target.columns as unknown as DatasetColumn[],
          );
          if (locked.dataset_id === datasetId) {
            const chart = await tx.chart.findUniqueOrThrow({
              where: { id: chartId },
              select: summarySelect,
            });
            return { chart, datasetRevision: null, mappings, orphaned: [], versions: [] };
          }
          // Someone else switched it while this waited for the chart.
          if (locked.dataset_id !== leaving?.dataset_id) {
            throw new Refused(409, SWITCHED_MEANWHILE);
          }
          if (held.ended === true) throw new Refused(503, { error: "unavailable" });
          held.slot = app.delivery.reserve(scopeKey);
          const versions = await beforeDatasetReplace(tx, {
            datasetId: locked.dataset_id,
            chartIds: [chartId],
            reason: "switch",
          });
          await markChanged(tx, { chartId }, userId);
          const chart = await tx.chart.update({
            where: { id: chartId },
            data: { datasetId, revision: { increment: 1 } },
            select: summarySelect,
          });
          // Its points and categories were in the other dataset (PRD D54).
          const orphaned = await orphanAnnotations(tx, { kind: "chart", chartId });
          return { chart, datasetRevision: target.revision, mappings, orphaned, versions };
        });
      } catch (err) {
        // Rolled back: release the place in the delivery order without sending anything.
        held.ended = true;
        if (held.slot !== undefined) app.delivery.settle(scopeKey, held.slot, null);
        if (err instanceof Refused) return reply.code(err.status).send(err.body);
        throw err;
      }
      const { chart, datasetRevision, mappings, orphaned, versions } = result;
      if (held.slot !== undefined && datasetRevision !== null) {
        app.delivery.settle(scopeKey, held.slot, () => {
          sendVersionsCreated(app.io, versions);
          app.io.to(chartRoom(chartId)).emit("dataset:updated", {
            datasetId,
            datasetRevision,
            reason: "switch",
            chartId,
          });
          viewersChanged(app.io, [chartRoom(chartId)]);
          sendAnnotationsUpdated(app.io, orphaned);
        });
      }
      return { chart, mappings };
    });
  };
}
