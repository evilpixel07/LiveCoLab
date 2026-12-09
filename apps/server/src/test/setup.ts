// Runs before each server test file: points DATABASE_URL at the test database and empties
// every table (except Prisma's migration history) so each file starts from a clean state.
import { beforeAll } from "vitest";
import { createDb } from "../db.js";
import { loadTestDatabaseUrl } from "./env.js";

const testDatabaseUrl = loadTestDatabaseUrl();
process.env.DATABASE_URL = testDatabaseUrl;

beforeAll(async () => {
  const db = createDb(testDatabaseUrl);
  try {
    await db.$executeRaw`
      DO $$
      DECLARE stmt text;
      BEGIN
        SELECT 'TRUNCATE TABLE '
            || string_agg(format('%I.%I', schemaname, tablename), ', ')
            || ' RESTART IDENTITY CASCADE'
          INTO stmt
          FROM pg_tables
          WHERE schemaname = 'public' AND tablename <> '_prisma_migrations';
        IF stmt IS NOT NULL THEN
          EXECUTE stmt;
        END IF;
      END $$`;
  } finally {
    await db.$disconnect();
  }
});
