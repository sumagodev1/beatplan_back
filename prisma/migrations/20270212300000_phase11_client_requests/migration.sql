-- Phase 11 (PHASE11_CONTRACT §13.B7a-3, P11-K38 / K40): issue comments are remembered like task comments, and what is
-- remembered has an end. Additive and safe to run twice.

ALTER TABLE "client_requests" DROP CONSTRAINT IF EXISTS "client_requests_kind_check";
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_kind_check"
  CHECK ("kind" IN ('TASK_COMMENT', 'PROFILE_CONFIRM', 'ISSUE_COMMENT'));

-- How long an id is remembered (platform setting, 90 days at least): files.maintenance deletes older rows.
INSERT INTO "platform_settings" ("key", "value", "version", "updated_at") VALUES
  ('client.requests', '{"retentionDays":730}', 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
CREATE INDEX IF NOT EXISTS "client_requests_tenant_id_created_at_idx" ON "client_requests"("tenant_id", "created_at");

-- The table stays append-only for the API, except for this clean-up: whatever the code asks for, a row of the last 90
-- days cannot be deleted.
GRANT DELETE ON "client_requests" TO beatplan_app;
DROP POLICY IF EXISTS client_requests_keep_policy ON "client_requests";
CREATE POLICY client_requests_keep_policy ON "client_requests" AS RESTRICTIVE FOR DELETE
  USING ("created_at" < CURRENT_TIMESTAMP - INTERVAL '90 days');
