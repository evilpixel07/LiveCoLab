-- The full dataset model (ARCHITECTURE.md section 8): source, restore revision, pipeline, and
-- row count on datasets; snapshots of past revisions; import reports. Existing data is kept.

-- CreateEnum
CREATE TYPE "dataset_source_type" AS ENUM ('sample', 'upload', 'open_meteo', 'frankfurter', 'copy');

-- CreateEnum
CREATE TYPE "dataset_snapshot_reason" AS ENUM ('created', 'import', 'refresh', 'checkpoint', 'restore');

-- CreateEnum
CREATE TYPE "import_status" AS ENUM ('succeeded', 'partial', 'rejected');

-- AlterTable
ALTER TABLE "datasets" ADD COLUMN     "last_restore_revision" INTEGER,
ADD COLUMN     "pipeline" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "row_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "source_type" "dataset_source_type" NOT NULL DEFAULT 'sample';

-- Existing datasets are the Sample data of M2 charts; count their rows.
UPDATE "datasets" AS d
SET "row_count" = (SELECT count(*) FROM "dataset_rows" AS r WHERE r."dataset_id" = d."id");

-- New datasets always name their source.
ALTER TABLE "datasets" ALTER COLUMN "source_type" DROP DEFAULT;
ALTER TABLE "datasets" ADD CONSTRAINT "datasets_row_count_check" CHECK ("row_count" >= 0);

-- CreateTable
CREATE TABLE "dataset_snapshots" (
    "dataset_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "columns" JSONB NOT NULL,
    "rows" BYTEA NOT NULL,
    "row_count" INTEGER NOT NULL,
    "reason" "dataset_snapshot_reason" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dataset_snapshots_pkey" PRIMARY KEY ("dataset_id","revision")
);

-- CreateTable
CREATE TABLE "import_reports" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "dataset_id" UUID,
    "status" "import_status" NOT NULL,
    "issues" JSONB NOT NULL DEFAULT '[]',
    "file_name" TEXT NOT NULL,
    "file_type" TEXT NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "import_reports_workspace_id_created_at_idx" ON "import_reports"("workspace_id", "created_at");

-- CreateIndex
CREATE INDEX "import_reports_dataset_id_idx" ON "import_reports"("dataset_id");

-- AddForeignKey
ALTER TABLE "dataset_snapshots" ADD CONSTRAINT "dataset_snapshots_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_reports" ADD CONSTRAINT "import_reports_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_reports" ADD CONSTRAINT "import_reports_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "datasets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_reports" ADD CONSTRAINT "import_reports_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

