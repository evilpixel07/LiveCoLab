-- CreateEnum
CREATE TYPE "chart_access_level" AS ENUM ('view', 'edit');

-- CreateTable
CREATE TABLE "chart_access" (
    "chart_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "level" "chart_access_level" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chart_access_pkey" PRIMARY KEY ("chart_id","user_id")
);

-- CreateIndex
CREATE INDEX "chart_access_user_id_idx" ON "chart_access"("user_id");

-- AddForeignKey
ALTER TABLE "chart_access" ADD CONSTRAINT "chart_access_chart_id_fkey" FOREIGN KEY ("chart_id") REFERENCES "charts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chart_access" ADD CONSTRAINT "chart_access_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
