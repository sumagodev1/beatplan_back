-- Phase 10 review M7: a batch receipt carries the time span of its samples (a buffer of yesterday uploaded this morning
-- counts for yesterday), and the purge by received_at gets an index that starts with it.
-- Nullable columns without default (catalogue-only change); rows written before keep NULL and count by received_at.
ALTER TABLE "tracking_batches" ADD COLUMN IF NOT EXISTS "first_sample_at" TIMESTAMPTZ(3);
ALTER TABLE "tracking_batches" ADD COLUMN IF NOT EXISTS "last_sample_at" TIMESTAMPTZ(3);
CREATE INDEX IF NOT EXISTS "tracking_batches_tenant_id_received_at_idx" ON "tracking_batches"("tenant_id", "received_at");
CREATE INDEX IF NOT EXISTS "tracking_batches_tenant_id_user_id_last_sample_at_idx"
  ON "tracking_batches"("tenant_id", "user_id", "last_sample_at");
