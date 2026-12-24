-- Phase 11 B7b (PHASE11_CONTRACT §13.B7b, P11-K47): until when a waiting or running export counts as paused by a busy
-- database (`waiting: DATABASE_BUSY` in the answer). Additive and safe to run twice.
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "busy_until" TIMESTAMPTZ(3);
