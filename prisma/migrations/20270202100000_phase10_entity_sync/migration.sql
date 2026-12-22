-- Phase 10 step N.3 (PHASE10_CONTRACT §7.3, module B3): offline custom records + form submissions on the phone.
-- entity_records joins the commit-ordered sync cursor (sync_xid trigger, Phase 8 review H6) for pull dataset
-- entity_records (records a person owns or created); gates mobile.records / mobile.forms; authz_version bump.
ALTER TABLE "entity_records" ADD COLUMN IF NOT EXISTS "sync_xid" BIGINT NOT NULL DEFAULT 0;
DROP TRIGGER IF EXISTS "entity_records_sync_xid" ON "entity_records";
CREATE TRIGGER "entity_records_sync_xid" BEFORE INSERT OR UPDATE ON "entity_records" FOR EACH ROW EXECUTE FUNCTION set_sync_xid();
CREATE INDEX IF NOT EXISTS "entity_records_tenant_owner_sync_idx" ON "entity_records" ("tenant_id", "owner_user_id", "sync_xid", "id");
CREATE INDEX IF NOT EXISTS "entity_records_tenant_creator_sync_idx" ON "entity_records" ("tenant_id", "created_by", "sync_xid", "id");
CREATE INDEX IF NOT EXISTS "entity_records_entity_owner_updated_idx" ON "entity_records" ("tenant_id", "entity_key", "owner_user_id", "updated_at" DESC);
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.records', ARRAY['entity.*.view', 'entity.*.create', 'entity.*.update']::TEXT[], 'Custom records on the phone: pull dataset entity_records, sync entity entity_record'),
  ('mobile.forms', ARRAY['form.submission.create']::TEXT[], 'Fill custom forms on the phone (sync entity form_submission)')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";
-- every organization re-reads its menu and permissions (served with /auth/me + bootstrap, keyed by authz_version)
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
