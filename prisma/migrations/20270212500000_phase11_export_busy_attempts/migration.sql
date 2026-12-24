-- Phase 11 (PHASE11_CONTRACT §13.B7a, P11-K44): attempts of an export that ended because the database was busy or
-- away are counted apart, so they do not use up the three attempts of the job. Additive and safe to run twice.
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "busy_attempts" INTEGER NOT NULL DEFAULT 0;
