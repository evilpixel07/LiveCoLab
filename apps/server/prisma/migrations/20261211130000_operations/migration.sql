-- CreateEnum
CREATE TYPE "operation_scope" AS ENUM ('chart', 'dataset');

-- CreateEnum
CREATE TYPE "operation_kind" AS ENUM ('setField', 'setCell');

-- CreateTable
CREATE TABLE "operations" (
    "op_id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "scope" "operation_scope" NOT NULL,
    "scope_id" UUID NOT NULL,
    "chart_id" UUID,
    "revision" INTEGER,
    "author_id" UUID,
    "kind" "operation_kind" NOT NULL,
    "target" JSONB NOT NULL,
    "value" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "operations_pkey" PRIMARY KEY ("op_id")
);

-- CreateIndex
CREATE INDEX "operations_chart_id_idx" ON "operations"("chart_id");

-- CreateIndex
CREATE INDEX "operations_workspace_id_idx" ON "operations"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "operations_scope_scope_id_revision_key" ON "operations"("scope", "scope_id", "revision");

-- AddForeignKey
ALTER TABLE "operations" ADD CONSTRAINT "operations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operations" ADD CONSTRAINT "operations_chart_id_fkey" FOREIGN KEY ("chart_id") REFERENCES "charts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operations" ADD CONSTRAINT "operations_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
