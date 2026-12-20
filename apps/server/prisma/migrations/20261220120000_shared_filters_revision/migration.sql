-- The chart revision that last changed the shared filters: a save made from an earlier one is
-- refused, so two editors never overwrite each other's filters unseen.
ALTER TABLE "charts" ADD COLUMN "shared_filters_revision" INTEGER NOT NULL DEFAULT 0;
