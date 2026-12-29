import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "./generated/prisma/client.js";

export type Db = PrismaClient;

/** The database client or an open transaction, for reads that must also run inside one. */
export type DbClient = Prisma.TransactionClient;

/** Creates a Prisma client backed by a `pg` connection pool. Connects lazily on first query. */
export function createDb(databaseUrl: string): Db {
  const adapter = new PrismaPg({
    connectionString: databaseUrl,
    // Also how long a query waits while every connection is busy. An edit may wait 10 s for one
    // (PRD D22), so a lower limit here would refuse it early.
    connectionTimeoutMillis: 10_000,
  });
  // Without the arguments of a failed query, which can hold what people typed: errors are logged.
  return new PrismaClient({ adapter, errorFormat: "minimal" });
}

/** A health check gives up after 4 s, so it answers within 5 s even when every connection is busy. */
const PING_TIMEOUT_MS = 4_000;

/** Runs `SELECT 1`. Resolves when the database answers within 4 s and rejects otherwise. */
export async function pingDb(db: Db): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("The database did not answer in time")),
      PING_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([db.$queryRaw`SELECT 1`, late]);
  } finally {
    clearTimeout(timer);
  }
}
