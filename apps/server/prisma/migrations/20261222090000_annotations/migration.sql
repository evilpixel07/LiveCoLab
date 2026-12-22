-- Annotations and their comment threads (EXP-05, PRD D54): numbered per chart, never reused.
-- CreateEnum
CREATE TYPE "annotation_status" AS ENUM ('open', 'resolved');

-- AlterTable
ALTER TABLE "charts" ADD COLUMN     "annotation_seq" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "annotations" (
    "id" UUID NOT NULL,
    "chart_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "dataset_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "anchor" JSONB NOT NULL,
    "status" "annotation_status" NOT NULL DEFAULT 'open',
    "orphaned" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "author_id" UUID NOT NULL,
    "comment_seq" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "annotations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "comments" (
    "id" UUID NOT NULL,
    "annotation_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "author_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "edited_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "annotations_dataset_id_idx" ON "annotations"("dataset_id");

-- CreateIndex
CREATE UNIQUE INDEX "annotations_chart_id_number_key" ON "annotations"("chart_id", "number");

-- CreateIndex
CREATE UNIQUE INDEX "comments_annotation_id_position_key" ON "comments"("annotation_id", "position");

-- AddForeignKey
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_chart_id_fkey" FOREIGN KEY ("chart_id") REFERENCES "charts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "annotations" ADD CONSTRAINT "annotations_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "comments" ADD CONSTRAINT "comments_annotation_id_fkey" FOREIGN KEY ("annotation_id") REFERENCES "annotations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

