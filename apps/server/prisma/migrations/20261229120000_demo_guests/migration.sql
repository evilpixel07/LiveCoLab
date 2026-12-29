-- AlterTable
ALTER TABLE "users" ADD COLUMN "guest_expires_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "users_guest_expires_at_idx" ON "users"("guest_expires_at");
