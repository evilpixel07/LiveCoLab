-- The chart revision that last changed the dataset comparison: a save made from an earlier one is
-- refused, as for the shared filters.
ALTER TABLE "charts" ADD COLUMN "comparison_revision" INTEGER NOT NULL DEFAULT 0;
