-- Phase 10 (PHASE10_CONTRACT §11.9.3): a task comment written on the phone is recorded with source MOBILE.
ALTER TABLE "task_history" DROP CONSTRAINT IF EXISTS "task_history_source_check";
ALTER TABLE "task_history"
  ADD CONSTRAINT "task_history_source_check" CHECK ("source" IN ('WEB', 'MOBILE', 'SYNC', 'JOB', 'SYSTEM'));
