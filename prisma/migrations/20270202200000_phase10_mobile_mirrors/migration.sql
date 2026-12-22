-- Phase 10 step N.4 (PHASE10_CONTRACT §7.2, module B2): manager read / act mirrors on the phone.
-- replan.record.manage opens on the phone too (POST /mobile/replanning-events*): catalogue channel WEB → BOTH.
-- No role template changes its calculated channel (every template holding the key is already BOTH); stored role
-- channels (confirmed by the Org Admin) are untouched.
UPDATE "permission_catalogue" SET "channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'replan.record.manage' AND "channel" = 'WEB';
-- every organization re-reads its permissions (served with /auth/me + bootstrap, keyed by authz_version)
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
