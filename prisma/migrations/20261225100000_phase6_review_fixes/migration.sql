-- Phase 6 review fixes (PHASE6_SECURITY_AUDIT / PHASE6_CODE_REVIEW_BACK, 2026-12-16; PHASE6_CONTRACT §11.8).
--  1. entity_records.locked_fields: fields whose values a workflow transition / approval relied on (approval rule
--     conditions watching that transition); changing them needs a new transition (READ_ONLY reason APPROVED).
--  2. approval_step_approvers.delegation_id: the standing delegation a delegate row came from (revoking it removes only
--     its own rows; per-request delegations keep theirs).
--  3. approval_requests.record_snapshot: record data + entity version at submit time (decided requests show it).
--  4. approval_settings: tenant data — role keys of the fallback / escalation approvers (default ORG_ADMIN).
--  5. Indexes: "decided" inbox, nodes_removed events of a tenant.
--  6. Limit max_workflows (feature catalogue + plans).
--  7. CONFIGURATOR template no longer reads form submissions (business data).

-- 1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE "entity_records" ADD COLUMN "locked_fields" TEXT[] NOT NULL DEFAULT '{}';

-- 2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE "approval_step_approvers" ADD COLUMN "delegation_id" UUID;
CREATE INDEX "approval_step_approvers_delegation_idx" ON "approval_step_approvers"("tenant_id", "delegation_id")
  WHERE "delegation_id" IS NOT NULL;

-- Backfill (owner, RLS lifted for the statement): a DELEGATED row that no per-request DELEGATE action created belongs
-- to the standing delegation of the same pair that was live when the row was added.
ALTER TABLE "approval_step_approvers" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_delegations" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_actions" NO FORCE ROW LEVEL SECURITY;
UPDATE "approval_step_approvers" a
   SET "delegation_id" = (
     SELECT d."id" FROM "approval_delegations" d
      WHERE d."tenant_id" = a."tenant_id" AND d."from_user_id" = a."delegated_from_user_id" AND d."to_user_id" = a."user_id"
        AND d."created_at" <= a."created_at"
      ORDER BY d."created_at" DESC LIMIT 1)
 WHERE a."via" = 'DELEGATED' AND a."delegated_from_user_id" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "approval_actions" x
                    WHERE x."tenant_id" = a."tenant_id" AND x."request_id" = a."request_id" AND x."action" = 'DELEGATE'
                      AND x."details"->>'toUserId' = a."user_id"::text);
ALTER TABLE "approval_actions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_delegations" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_step_approvers" FORCE ROW LEVEL SECURITY;

-- 3 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE "approval_requests" ADD COLUMN "record_snapshot" JSONB;
ALTER TABLE "approval_requests" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "entity_records" NO FORCE ROW LEVEL SECURITY;
-- Older requests: the best snapshot available is the record as it is now.
UPDATE "approval_requests" r
   SET "record_snapshot" = jsonb_build_object('data', e."data", 'entityVersion', e."entity_version", 'title', e."title")
  FROM "entity_records" e
 WHERE e."id" = r."record_id" AND e."tenant_id" = r."tenant_id" AND r."record_snapshot" IS NULL;
ALTER TABLE "entity_records" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_requests" FORCE ROW LEVEL SECURITY;

-- 4 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE "approval_settings" (
  "tenant_id"          UUID         NOT NULL,
  -- Role keys whose holders are the fallback / escalation approvers (they must still hold approval.request.act and
  -- cover the record). Default = the organization administrator role.
  "fallback_role_keys" TEXT[]       NOT NULL DEFAULT ARRAY['ORG_ADMIN']::TEXT[],
  "version"            INTEGER      NOT NULL DEFAULT 1,
  "updated_by"         UUID,
  "updated_at"         TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "approval_settings_pkey" PRIMARY KEY ("tenant_id"),
  CONSTRAINT "approval_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  CONSTRAINT "approval_settings_roles_chk" CHECK (cardinality("fallback_role_keys") BETWEEN 1 AND 10)
);
ALTER TABLE "approval_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "approval_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "approval_settings"
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON "approval_settings" TO beatplan_app;

-- 5 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
-- GET /approvals/inbox?box=decided: requests a person decided.
CREATE INDEX "approval_actions_actor_idx" ON "approval_actions"("tenant_id", "actor_user_id", "request_id");
-- approvals.maintenance reads only the organization's hierarchy.nodes_removed events (not the whole outbox).
CREATE INDEX "outbox_events_nodes_removed_idx" ON "outbox_events"("tenant_id", "created_at", "id")
  WHERE "event_type" = 'hierarchy.nodes_removed';

-- 6 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
INSERT INTO "feature_catalogue" ("key", "kind", "category", "labels", "unit", "sort_order", "updated_at") VALUES
  ('max_workflows', 'LIMIT', 'LIMIT', '{"en":"Workflows"}'::jsonb, 'workflows',
   (SELECT COALESCE(max("sort_order"), 0) + 1 FROM "feature_catalogue"), CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "plan_entitlements" ("id", "plan_id", "feature_key", "enabled", "limit_value")
SELECT gen_random_uuid(), p."id", 'max_workflows', true,
       CASE p."key" WHEN 'PROFESSIONAL' THEN 30 WHEN 'ENTERPRISE' THEN NULL ELSE 0 END
  FROM "subscription_plans" p
 WHERE NOT EXISTS (SELECT 1 FROM "plan_entitlements" e WHERE e."plan_id" = p."id" AND e."feature_key" = 'max_workflows');

-- 7 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
UPDATE "role_templates" SET "permission_keys" = array_remove("permission_keys", 'form.submission.view'),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'CONFIGURATOR';
