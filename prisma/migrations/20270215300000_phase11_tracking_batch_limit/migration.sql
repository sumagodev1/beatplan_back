-- Phase 11: the accuracy limit (gps.accuracyThresholdM) that ingest applied to a batch. The setting can change later; the
-- timeline shows the limit that decided about these positions, never today's. NULL: received before this column.
ALTER TABLE "tracking_batches" ADD COLUMN IF NOT EXISTS "accuracy_limit_m" DOUBLE PRECISION;
