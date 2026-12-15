-- Counts saved transformation pipeline changes. A save names the version it started from and
-- is refused when another save came first (D43).
ALTER TABLE "datasets" ADD COLUMN "pipeline_version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "datasets" ADD CONSTRAINT "datasets_pipeline_version_check" CHECK ("pipeline_version" >= 0);
