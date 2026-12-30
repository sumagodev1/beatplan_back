-- Phase 11 B3d (PHASE11_CONTRACT §2.6, §12.1): progress of the step `backfill` (one row per organization).
-- backfill_from: every day from here to today holds facts (NULL = not begun; older days answer BUILDING);
-- backfill_until: the oldest day it fills (400 days before its start, not before the organization's first day);
-- backfill_user: the last person done of the day before backfill_from (a stop goes on after them);
-- productive_*: the one-time filling of visits.productive (visits completed before productive_before, by id).
-- The backfill writes every person-day again, also rows that B3b wrote before the attendance and tracking columns
-- existed (code review C8: they hold NULL there until something marks them).
ALTER TABLE "kpi_fact_state"
  ADD COLUMN "backfill_from" DATE,
  ADD COLUMN "backfill_until" DATE,
  ADD COLUMN "backfill_user" UUID,
  ADD COLUMN "backfill_done_at" TIMESTAMPTZ(3),
  ADD COLUMN "productive_before" TIMESTAMPTZ(3),
  ADD COLUMN "productive_after" UUID,
  ADD COLUMN "productive_done_at" TIMESTAMPTZ(3);
