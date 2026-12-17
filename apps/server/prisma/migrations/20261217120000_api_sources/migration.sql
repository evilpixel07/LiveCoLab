-- Public API sources (ARCHITECTURE.md section 11.3): one per API dataset, and a shared cache of
-- validated provider responses keyed by provider and parameter hash.
CREATE TYPE "api_provider" AS ENUM ('open_meteo', 'frankfurter');

CREATE TABLE "api_sources" (
    "dataset_id" UUID NOT NULL,
    "provider" "api_provider" NOT NULL,
    "params" JSONB NOT NULL,
    "shape" TEXT,
    "last_success_at" TIMESTAMPTZ(3),
    "last_attempt_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "encrypted_credential" BYTEA,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_sources_pkey" PRIMARY KEY ("dataset_id"),
    CONSTRAINT "api_sources_shape_check" CHECK ("shape" IS NULL OR "shape" IN ('long', 'wide'))
);

ALTER TABLE "api_sources" ADD CONSTRAINT "api_sources_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "api_cache" (
    "provider" "api_provider" NOT NULL,
    "params_hash" TEXT NOT NULL,
    "body" JSONB NOT NULL,
    "fetched_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_cache_pkey" PRIMARY KEY ("provider", "params_hash")
);

CREATE INDEX "api_cache_expires_at_idx" ON "api_cache"("expires_at");
