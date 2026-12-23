-- CreateEnum
CREATE TYPE "share_link_type" AS ENUM ('link', 'embed');

-- CreateEnum
CREATE TYPE "share_link_audience" AS ENUM ('public', 'members');

-- CreateTable
CREATE TABLE "share_links" (
    "id" UUID NOT NULL,
    "chart_id" UUID NOT NULL,
    "type" "share_link_type" NOT NULL,
    "audience" "share_link_audience" NOT NULL,
    "name" TEXT,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "share_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "share_links_token_hash_key" ON "share_links"("token_hash");

-- CreateIndex
CREATE INDEX "share_links_chart_id_idx" ON "share_links"("chart_id");

-- AddForeignKey
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_chart_id_fkey" FOREIGN KEY ("chart_id") REFERENCES "charts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- An embed cannot ask its visitors to sign in.
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_embed_public_check" CHECK ("type" = 'link' OR "audience" = 'public');
