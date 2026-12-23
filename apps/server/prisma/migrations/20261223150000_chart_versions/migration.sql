-- Version history (COL-03, PRD D58): checkpoints of each chart, and what each chart has changed
-- since its last one.
-- CreateEnum
CREATE TYPE "version_kind" AS ENUM ('auto', 'named', 'forced', 'restore');

-- AlterTable
ALTER TABLE "charts" ADD COLUMN     "last_op_at" TIMESTAMPTZ(3),
ADD COLUMN     "ops_since_version" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "version_author_ids" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN     "version_seq" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "chart_versions" (
    "id" UUID NOT NULL,
    "chart_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "kind" "version_kind" NOT NULL,
    "label" TEXT,
    "title" TEXT NOT NULL,
    "type" "chart_type" NOT NULL,
    "config" JSONB NOT NULL,
    "chart_revision" INTEGER NOT NULL,
    "dataset_id" UUID NOT NULL,
    "dataset_revision" INTEGER NOT NULL,
    "pipeline" JSONB NOT NULL,
    "author_ids" UUID[],
    "summary" JSONB NOT NULL,
    "restored_from_version" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chart_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "chart_versions_chart_id_number_key" ON "chart_versions"("chart_id", "number");

-- CreateIndex
CREATE INDEX "chart_versions_dataset_id_dataset_revision_idx" ON "chart_versions"("dataset_id", "dataset_revision");

-- CreateIndex
CREATE INDEX "charts_dataset_id_idx" ON "charts"("dataset_id");

-- CreateIndex
CREATE INDEX "charts_last_op_at_idx" ON "charts"("last_op_at");

-- AddForeignKey
ALTER TABLE "chart_versions" ADD CONSTRAINT "chart_versions_chart_id_fkey" FOREIGN KEY ("chart_id") REFERENCES "charts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chart_versions" ADD CONSTRAINT "chart_versions_dataset_id_dataset_revision_fkey" FOREIGN KEY ("dataset_id", "dataset_revision") REFERENCES "dataset_snapshots"("dataset_id", "revision") ON DELETE NO ACTION ON UPDATE CASCADE;
