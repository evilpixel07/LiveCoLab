-- The refresh now running for an API source: only its holder may store a result, and no other
-- refresh starts until it ends or, if its server stopped, the claim expires.
ALTER TABLE "api_sources" ADD COLUMN "refresh_id" UUID,
ADD COLUMN "refresh_expires_at" TIMESTAMPTZ(3);
