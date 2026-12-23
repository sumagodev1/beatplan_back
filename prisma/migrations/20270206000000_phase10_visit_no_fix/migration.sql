-- Phase 10 (simulator report H8, final rule §11.8): a visit check-in without a position follows visit.outOfRadiusAction
-- (no separate policy field). The phone sends why it had no position (noFixReason); it is kept on the visit for review.
ALTER TABLE "visits" ADD COLUMN "no_fix_reason" TEXT;

-- the interim field visit.noLocationAction (20270205900000) is withdrawn: catalogue row and any saved values
DELETE FROM "policy_fields" WHERE "path" = 'visit.noLocationAction';
UPDATE "tenants" SET "policy_settings" = "policy_settings" #- '{visit,noLocationAction}'
 WHERE "policy_settings" -> 'visit' ? 'noLocationAction';

-- organization by organization under the tenant policy (FORCE RLS), no table lock: saved overrides lose the withdrawn
-- path, and visits flagged with the interim flag NO_LOCATION carry the final flag NO_FIX
DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    UPDATE "role_policy_overrides" SET "policy" = "policy" #- '{visit,noLocationAction}'
     WHERE "tenant_id" = t AND "policy" -> 'visit' ? 'noLocationAction';
    UPDATE "user_policy_overrides" SET "policy" = "policy" #- '{visit,noLocationAction}'
     WHERE "tenant_id" = t AND "policy" -> 'visit' ? 'noLocationAction';
    UPDATE "visits" SET "flags" = array_replace("flags", 'NO_LOCATION', 'NO_FIX')
     WHERE "tenant_id" = t AND 'NO_LOCATION' = ANY("flags");
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;

-- Correction of 20270205500000 (system role repair) as first published: its role query did not filter by organization,
-- so where the migration ran with row security bypassed, a repair could be audited under another organization's id.
-- Each such audit row gets its role's organization; each organization's authorization cache is refreshed once.
UPDATE "audit_logs" a SET "tenant_id" = ro."tenant_id"
  FROM "roles" ro
 WHERE a."entity" = 'role' AND a."action" IN ('role.permissions_repaired', 'role.repair_skipped')
   AND a."entity_id" = ro."id"::text AND a."tenant_id" <> ro."tenant_id";
UPDATE "tenants" t SET "authz_version" = "authz_version" + 1
 WHERE EXISTS (SELECT 1 FROM "audit_logs" a WHERE a."tenant_id" = t."id" AND a."action" = 'role.permissions_repaired');
