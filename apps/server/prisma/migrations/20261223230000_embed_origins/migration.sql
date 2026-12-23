-- AlterTable
ALTER TABLE "share_links" ADD COLUMN "allowed_origins" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Only embeds are framed by other sites. An embed without any (made before this) is framed by none.
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_origins_embed_check" CHECK ("type" = 'embed' OR cardinality("allowed_origins") = 0);
