-- Phase 11, P11-C51: how much the phone says it has not sent yet (numbers only), shown before somebody leaves or moves.
-- NULL = never reported (an older app), which is "not known", not 0. Additive.
ALTER TABLE "devices" ADD COLUMN "unsent_operations" INTEGER;
ALTER TABLE "devices" ADD COLUMN "unsent_files" INTEGER;
ALTER TABLE "devices" ADD COLUMN "unsent_oldest_at" TIMESTAMPTZ(3);
ALTER TABLE "devices" ADD COLUMN "unsent_reported_at" TIMESTAMPTZ(3);
-- the newest work received of one person
CREATE INDEX "processed_sync_operations_tenant_id_user_id_created_at_idx"
  ON "processed_sync_operations"("tenant_id", "user_id", "created_at");
