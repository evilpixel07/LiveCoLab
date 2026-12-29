import { randomUUID } from "node:crypto";
import { CHART_CONFIG_SCHEMAS, type ChartType } from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { newSession } from "../auth/session.js";
import { positionKey } from "../datasets/rows.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Db, DbClient } from "../db.js";
import type { Prisma } from "../generated/prisma/client.js";
import { saveVersion } from "../versions/model.js";
import {
  COUNTRIES,
  GLOBAL_BY_MONTH,
  GLOBAL_BY_YEAR,
  NORTH_BY_YEAR,
  SOUTH_BY_YEAR,
} from "./figures.js";

// The demo (PRD D74): a visitor without an account gets a guest account and a workspace of their
// own, filled with public figures. Both are deleted when the guest expires.

/** How long a guest and their workspace last (PROPOSAL). */
export const DEMO_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** Most guests at once, so demos cannot fill the database (PROPOSAL). */
export const DEMO_MAX_GUESTS = 200;

const DEMO_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 30_000 } as const;

/** Writes the demo's comments and its welcome message. Nobody can sign in as it. */
const GUIDE_ID = "00000000-0000-4000-8000-00000000de70";
const GUIDE_NAME = "LiveCoLab guide";

const WELCOME = `Welcome! This workspace is your own. Try this:
1. Open a chart in a second browser window next to this one, then change its title or a cell and watch the other window.
2. Click a point on a chart and leave a comment.
3. Open History to go back to an earlier version.
4. To work with someone else, make an invite link in Settings.`;

export const DEMO_CREDITS = `The figures are real. Temperatures: GISTEMP Team, 2026: GISS Surface Temperature Analysis (GISTEMP), version 4, NASA Goddard Institute for Space Studies, https://data.giss.nasa.gov/gistemp/, accessed 2026-12-29. Countries: World Bank, World Development Indicators, https://data.worldbank.org, licensed CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); 2023, rounded, population in millions.`;

type Column = readonly [name: string, type: "string" | "number"];

async function addDataset(
  tx: DbClient,
  workspaceId: string,
  name: string,
  columns: readonly Column[],
  figures: readonly (readonly (string | number)[])[],
) {
  const ids = columns.map(() => randomUUID());
  const rowIds = figures.map(() => randomUUID());
  const { id } = await tx.dataset.create({
    data: {
      workspaceId,
      name,
      columns: columns.map(([title, type], index) => ({ id: ids[index], name: title, type })),
      sourceType: "sample",
      rowCount: figures.length,
    },
    select: { id: true },
  });
  await tx.datasetRow.createMany({
    data: figures.map((row, index) => ({
      datasetId: id,
      rowId: rowIds[index] ?? "",
      position: positionKey(index),
      data: Object.fromEntries(row.map((value, column) => [ids[column], value])),
    })),
  });
  await writeDatasetSnapshot(tx, id, "created");
  return { id, columns: ids, rowIds };
}

async function addChart(
  tx: DbClient,
  workspaceId: string,
  datasetId: string,
  type: ChartType,
  title: string,
  config: object,
  comment?: { anchor: Prisma.InputJsonObject; body: string },
): Promise<string> {
  const { id } = await tx.chart.create({
    data: {
      workspaceId,
      datasetId,
      type,
      title,
      config: CHART_CONFIG_SCHEMAS[type].parse(config) as Prisma.InputJsonObject,
      versionAuthorIds: [GUIDE_ID],
      ...(comment === undefined
        ? {}
        : {
            annotationSeq: 1,
            annotations: {
              create: {
                workspaceId,
                datasetId,
                number: 1,
                anchor: comment.anchor,
                authorId: GUIDE_ID,
                commentSeq: 1,
                comments: { create: { position: 1, authorId: GUIDE_ID, body: comment.body } },
              },
            },
          }),
    },
    select: { id: true },
  });
  await saveVersion(tx, id, "auto", { start: "created" });
  return id;
}

/** Fills a new workspace. Returns the chart to open first. */
async function fillWorkspace(tx: DbClient, workspaceId: string): Promise<string> {
  const change: Column = ["Change", "number"];
  const byYear: Column[] = [["Year", "string"], change];
  const countries = await addDataset(
    tx,
    workspaceId,
    "Countries in 2023 (World Bank, CC BY 4.0)",
    [
      ["Country", "string"],
      ["Region", "string"],
      ["Income group", "string"],
      ["Population, millions", "number"],
      ["Income per person", "number"],
      ["Life expectancy", "number"],
    ],
    COUNTRIES,
  );
  const [country, , group, population, income, life] = countries.columns;
  await addChart(tx, workspaceId, countries.id, "bar", "The largest countries", {
    encoding: { x: country, y: [population] },
    axes: { x: { label: "Country" }, y: { label: "People, millions" } },
    colorScheme: "blue",
    filters: { shared: [{ columnId: population, op: "gte", value: 120 }] },
  });
  await addChart(
    tx,
    workspaceId,
    countries.id,
    "scatter",
    "Do people in richer countries live longer?",
    {
      encoding: { x: income, y: [life], series: group },
      axes: {
        x: { label: "Income per person, 2021 international dollars" },
        y: { label: "Life expectancy, years" },
      },
    },
  );

  const months = await addDataset(
    tx,
    workspaceId,
    "Global temperature by month (NASA GISTEMP)",
    [["Year", "string"], ["Month", "string"], change],
    GLOBAL_BY_MONTH,
  );
  const [monthYear, month, monthChange] = months.columns;
  await addChart(tx, workspaceId, months.id, "heatmap", "Every month since 2006", {
    encoding: { x: month, y: [monthYear], value: monthChange },
    axes: { x: { label: "Month" }, y: { label: "Year" } },
    colorScheme: "raspberry",
  });

  const north = await addDataset(
    tx,
    workspaceId,
    "Northern Hemisphere temperature (NASA GISTEMP)",
    [
      ["Year", "string"],
      ["North", "number"],
    ],
    NORTH_BY_YEAR,
  );
  const south = await addDataset(
    tx,
    workspaceId,
    "Southern Hemisphere temperature (NASA GISTEMP)",
    [
      ["Year", "string"],
      ["South", "number"],
    ],
    SOUTH_BY_YEAR,
  );
  await addChart(tx, workspaceId, north.id, "line", "The north warms faster than the south", {
    encoding: { x: north.columns[0], y: [north.columns[1]] },
    axes: { x: { label: "Year" }, y: { label: "°C compared with 1951 to 1980" } },
    comparison: {
      datasetId: south.id,
      joinColumnId: north.columns[0],
      comparisonJoinColumnId: south.columns[0],
      y: [south.columns[1]],
      layout: "overlay",
    },
  });

  const years = await addDataset(
    tx,
    workspaceId,
    "Global temperature by year (NASA GISTEMP)",
    byYear,
    GLOBAL_BY_YEAR,
  );
  const [year, yearChange] = years.columns;
  const warmest = GLOBAL_BY_YEAR.reduce(
    (best, [, value], index) => (value > (GLOBAL_BY_YEAR[best]?.[1] ?? -Infinity) ? index : best),
    0,
  );
  return addChart(
    tx,
    workspaceId,
    years.id,
    "line",
    "How much warmer is the world?",
    {
      encoding: { x: year, y: [yearChange] },
      axes: { x: { label: "Year" }, y: { label: "°C compared with 1951 to 1980" } },
    },
    {
      anchor: {
        kind: "point",
        rowId: years.rowIds[warmest] ?? "",
        seriesKey: JSON.stringify([yearChange, null]),
      },
      body: "The warmest year in this series. Reply here, or click another point to add your own comment.",
    },
  );
}

/** A new guest with their own demo workspace and session, or null when there are too many. */
export async function createDemo(db: Db, unusableHash: string, now = new Date()) {
  const guests = await db.user.count({ where: { guestExpiresAt: { gt: now } } });
  if (guests >= DEMO_MAX_GUESTS) return null;
  const guestExpiresAt = new Date(now.getTime() + DEMO_LIFETIME_MS);
  const session = newSession(now);
  session.data.expiresAt = guestExpiresAt;
  // Outside the transaction, so two first visitors do not wait for each other's demo.
  await db.user.createMany({
    data: {
      id: GUIDE_ID,
      email: `guide-${randomUUID()}@demo.invalid`,
      displayName: GUIDE_NAME,
      passwordHash: unusableHash,
    },
    skipDuplicates: true,
  });
  return db.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email: `guest-${randomUUID()}@demo.invalid`,
        displayName: "Guest",
        passwordHash: unusableHash,
        guestExpiresAt,
        sessions: { create: session.data },
      },
      select: { id: true, email: true, displayName: true, guestExpiresAt: true },
    });
    const messages = [DEMO_CREDITS, WELCOME];
    const { id: workspaceId } = await tx.workspace.create({
      data: {
        name: "Demo workspace",
        createdById: user.id,
        memberships: { create: { userId: user.id, role: "admin" } },
        chatSeq: messages.length,
        chatMessages: {
          create: messages.map((body, index) => ({
            seq: index + 1,
            clientMsgId: randomUUID(),
            authorId: GUIDE_ID,
            body,
          })),
        },
      },
      select: { id: true },
    });
    const chartId = await fillWorkspace(tx, workspaceId);
    return { user, session, workspaceId, chartId };
  }, DEMO_TRANSACTION_LIMITS);
}

/** Deletes one expired guest with every workspace they made. False when another instance has them. */
async function deleteGuest(app: FastifyInstance, db: Db, userId: string): Promise<boolean> {
  const gone = await db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<unknown[]>`
      SELECT 1 FROM users WHERE id = ${userId}::uuid AND guest_expires_at IS NOT NULL
      FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return null;
    const own = { workspace: { createdById: userId } };
    const charts = await tx.chart.findMany({ where: own, select: { id: true } });
    const members = await tx.membership.findMany({ where: own, select: { userId: true } });
    const links = await tx.shareLink.findMany({ where: { chart: own }, select: { id: true } });
    const sessions = await tx.session.findMany({ where: { userId }, select: { id: true } });
    await tx.workspace.deleteMany({ where: { createdById: userId } });
    // What they wrote in someone else's workspace, joined by invite, stays, with its author.
    const wrote =
      (await tx.annotation.count({ where: { authorId: userId } })) +
      (await tx.comment.count({ where: { authorId: userId } })) +
      (await tx.chatMessage.count({ where: { authorId: userId } }));
    if (wrote === 0) {
      await tx.user.delete({ where: { id: userId } });
    } else {
      await tx.session.deleteMany({ where: { userId } });
      await tx.membership.deleteMany({ where: { userId } });
      await tx.user.update({ where: { id: userId }, data: { guestExpiresAt: null } });
    }
    return { charts, members, links, sessions };
  }, DEMO_TRANSACTION_LIMITS);
  if (gone === null) return false;
  for (const { id } of gone.sessions) app.realtime.endSession(id);
  for (const { id } of gone.links) app.realtime.endShareLink(id);
  for (const { id } of gone.charts) await app.realtime.recomputeChartAccess({ chartId: id });
  for (const id of new Set(gone.members.map((member) => member.userId))) {
    await app.realtime.recheckChat(id);
  }
  return true;
}

/** Deletes the guests whose time is up. Returns how many. */
export async function deleteExpiredGuests(
  app: FastifyInstance,
  db: Db,
  now = new Date(),
): Promise<number> {
  const expired = await db.user.findMany({
    where: { guestExpiresAt: { lte: now } },
    orderBy: { guestExpiresAt: "asc" },
    take: 100,
    select: { id: true },
  });
  let deleted = 0;
  for (const { id } of expired) if (await deleteGuest(app, db, id)) deleted += 1;
  return deleted;
}
