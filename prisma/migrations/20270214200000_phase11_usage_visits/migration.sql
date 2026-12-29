-- Phase 11 (PHASE11_CONTRACT §4.4, RPT-19): completed visits of the day in the daily usage. NULL = measured before this
-- version. Additive and safe to run twice.
ALTER TABLE "usage_daily" ADD COLUMN IF NOT EXISTS "completed_visits" INTEGER;
