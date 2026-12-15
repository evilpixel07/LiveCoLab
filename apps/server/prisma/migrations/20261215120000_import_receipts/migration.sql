-- A confirmed upload keeps a small receipt instead of its parsed cells, so a retry of the same
-- confirm gets the original answer without importing twice (PRD D40).
ALTER TABLE "pending_uploads" ADD COLUMN "receipt" JSONB;
ALTER TABLE "pending_uploads" ADD COLUMN "request_hash" TEXT;
ALTER TABLE "pending_uploads" ADD CONSTRAINT "pending_uploads_receipt_hash_check"
  CHECK (("receipt" IS NULL) = ("request_hash" IS NULL));
