-- Phase 7 review fixes (PHASE7_CONTRACT §11.8, 2026-12-16)

-- Security L7 / review L6: the uploader stays in created_by; the committer is recorded separately.
ALTER TABLE "import_jobs" ADD COLUMN "committed_by" UUID;

-- Review M4: customer codes are unique per organization ignoring case and surrounding spaces (soft-deleted rows
-- included, as the exact unique key always did). Replaces the non-unique normalized index.
DROP INDEX IF EXISTS "customers_code_norm_idx";
CREATE UNIQUE INDEX "customers_code_norm_key" ON "customers"("tenant_id", upper(btrim("code")));
