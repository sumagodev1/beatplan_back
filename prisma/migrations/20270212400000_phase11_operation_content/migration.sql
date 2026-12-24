-- Phase 11 (PHASE11_CONTRACT §13.B7a-2, P11-K43): an operation id that comes back with other content is told, not
-- answered with the first result. The keyed hash of what was sent; NULL on rows written before (nothing to compare).
-- Additive and safe to run twice.
ALTER TABLE "form_submissions" ADD COLUMN IF NOT EXISTS "content_hash" TEXT;
ALTER TABLE "workflow_transitions_log" ADD COLUMN IF NOT EXISTS "content_hash" TEXT;
ALTER TABLE "approval_actions" ADD COLUMN IF NOT EXISTS "content_hash" TEXT;
ALTER TABLE "processed_sync_operations" ADD COLUMN IF NOT EXISTS "content_hash" TEXT;

-- issues and customers created with an operationId (outside the sync push)
ALTER TABLE "client_requests" DROP CONSTRAINT IF EXISTS "client_requests_kind_check";
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_kind_check"
  CHECK ("kind" IN ('TASK_COMMENT', 'PROFILE_CONFIRM', 'ISSUE_COMMENT', 'ISSUE_CREATE', 'CUSTOMER_CREATE'));
