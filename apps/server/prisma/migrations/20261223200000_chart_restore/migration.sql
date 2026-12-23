-- The chart revision a restore last wrote (COL-04, PRD D60): edits based on an older one are refused.
-- AlterTable
ALTER TABLE "charts" ADD COLUMN     "last_restore_revision" INTEGER;
