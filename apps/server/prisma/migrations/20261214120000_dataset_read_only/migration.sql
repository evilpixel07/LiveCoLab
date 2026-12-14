-- Datasets from public API sources are read-only; uploads and Sample data are not.
ALTER TABLE "datasets" ADD COLUMN "read_only" BOOLEAN NOT NULL DEFAULT false;
