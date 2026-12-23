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
