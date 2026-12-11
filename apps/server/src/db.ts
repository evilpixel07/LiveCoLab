import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "./generated/prisma/client.js";

export type Db = PrismaClient;

/** The database client or an open transaction, for reads that must also run inside one. */
export type DbClient = Prisma.TransactionClient;

/** Creates a Prisma client backed by a `pg` connection pool. Connects lazily on first query. */
export function createDb(databaseUrl: string): Db {
  const adapter = new PrismaPg({
    connectionString: databaseUrl,
    // pg waits forever by default; fail fast so /healthz reports an unreachable database.
    connectionTimeoutMillis: 5_000,
  });
  return new PrismaClient({ adapter });
}

/** Runs `SELECT 1`. Resolves when the database answers and rejects otherwise. */
export async function pingDb(db: Db): Promise<void> {
  await db.$queryRaw`SELECT 1`;
}
