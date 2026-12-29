import { randomBytes, randomUUID } from "node:crypto";
import { newSession } from "@livecolab/server/src/auth/session.js";
import { positionKey } from "@livecolab/server/src/datasets/rows.js";
import type { Db } from "@livecolab/server/src/db.js";
import { saveVersion } from "@livecolab/server/src/versions/model.js";

// The load test's own people and workspace. They go straight into the database, because the
// sign-up and sign-in limits rightly refuse a hundred accounts from one address.

/** Marks everything the load test makes. `.invalid` can never be a real mail domain (RFC 2606). */
const EMAIL_DOMAIN = "@livecolab-load-test.invalid";
const ROWS_PER_INSERT = 5_000;

export interface LoadClient {
  userId: string;
  /** The raw session token. Kept in memory only. */
  token: string;
  chart: LoadChart;
}

export interface LoadChart {
  chartId: string;
  datasetId: string;
  valueColumnId: string;
  rowIds: string[];
}

export interface LoadData {
  workspaceId: string;
  clients: LoadClient[];
  /** The chart whose opening is timed. */
  large: LoadChart;
}

/** The form of an Argon2id hash with random contents, so no password matches it. */
const unusableHash = () => {
  const part = (bytes: number) => randomBytes(bytes).toString("base64").replaceAll("=", "");
  return `$argon2id$v=19$m=65536,t=3,p=4$${part(16)}$${part(32)}`;
};

async function addChart(
  db: Db,
  workspaceId: string,
  userId: string,
  title: string,
  rows: number,
): Promise<LoadChart> {
  const [dayId, visitsId, signupsId] = [randomUUID(), randomUUID(), randomUUID()];
  const data = Array.from({ length: rows }, (_, index) => ({
    rowId: randomUUID(),
    position: positionKey(index),
    data: {
      [dayId]: `Day ${index + 1}`,
      [visitsId]: Math.round(1000 + 400 * Math.sin(index / 40) + Math.random() * 200),
      [signupsId]: Math.round(100 + Math.random() * 50),
    },
  }));
  const { id: datasetId } = await db.dataset.create({
    data: {
      workspaceId,
      name: `${title} data`,
      sourceType: "upload",
      rowCount: rows,
      columns: [
        { id: dayId, name: "Day", type: "string" },
        { id: visitsId, name: "Visits", type: "number" },
        { id: signupsId, name: "Sign-ups", type: "number" },
      ],
    },
  });
  for (let from = 0; from < rows; from += ROWS_PER_INSERT) {
    await db.datasetRow.createMany({
      data: data.slice(from, from + ROWS_PER_INSERT).map((row) => ({ datasetId, ...row })),
    });
  }
  const chartId = await db.$transaction(
    async (tx) => {
      const { id } = await tx.chart.create({
        data: {
          workspaceId,
          datasetId,
          title,
          type: "line",
          config: { encoding: { x: dayId, y: [visitsId] } },
          versionAuthorIds: [userId],
        },
      });
      // As for every chart made in the app.
      await saveVersion(tx, id, "auto", { start: "created" });
      return id;
    },
    { maxWait: 10_000, timeout: 60_000 },
  );
  return { chartId, datasetId, valueColumnId: visitsId, rowIds: data.map((row) => row.rowId) };
}

export async function addLoadData(
  db: Db,
  size: { clients: number; charts: number; rows: number; largeRows: number },
): Promise<LoadData> {
  const run = randomBytes(4).toString("hex");
  const people = Array.from({ length: size.clients }, (_, index) => ({
    userId: randomUUID(),
    session: newSession(),
    name: `Load test ${index + 1}`,
    email: `${run}-${index + 1}${EMAIL_DOMAIN}`,
  }));
  const [owner] = people;
  if (owner === undefined) throw new Error("At least one client is needed");
  await db.user.createMany({
    data: people.map(({ userId, name, email }) => ({
      id: userId,
      email,
      displayName: name,
      passwordHash: unusableHash(),
    })),
  });
  await db.session.createMany({
    data: people.map(({ userId, session }) => ({ userId, ...session.data })),
  });
  const { id: workspaceId } = await db.workspace.create({
    data: { name: `Load test ${run}`, createdById: owner.userId },
  });
  await db.membership.createMany({
    data: people.map(({ userId }) => ({
      workspaceId,
      userId,
      role: userId === owner.userId ? ("admin" as const) : ("editor" as const),
    })),
  });
  const charts: LoadChart[] = [];
  for (let index = 0; index < size.charts; index += 1) {
    charts.push(
      await addChart(db, workspaceId, owner.userId, `Load chart ${index + 1}`, size.rows),
    );
  }
  const large = await addChart(db, workspaceId, owner.userId, "Large chart", size.largeRows);
  return {
    workspaceId,
    large,
    clients: people.map(({ userId, session }, index) => ({
      userId,
      token: session.token,
      chart: charts[index % charts.length] ?? large,
    })),
  };
}

/** Deletes what this and any interrupted load test made, and nothing else. */
export async function removeLoadData(db: Db): Promise<{ workspaces: number; users: number }> {
  const made = { email: { endsWith: EMAIL_DOMAIN } };
  // Its charts, datasets, operations, and versions go with it.
  const workspaces = await db.workspace.deleteMany({ where: { createdBy: made } });
  const users = await db.user.deleteMany({ where: made });
  return { workspaces: workspaces.count, users: users.count };
}
