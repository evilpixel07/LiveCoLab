-- Who saved a named version (COL-03, PRD D59); null for versions the server saves by itself.
-- AlterTable
ALTER TABLE "chart_versions" ADD COLUMN     "saved_by" UUID;
