-- Phase 10 simulator report C2a: the attendance pull left out field_work_started_at, so phones that already pulled a day
-- with a start hold it without the start. Touching those rows gives them a new sync_xid (trigger set_sync_xid), so every
-- phone receives them again on its next pull. version is unchanged (no phone edit conflicts). Only days with a start
-- (Phase 10 rows, few); organization by organization under the tenant policy, no table lock.
DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    UPDATE "attendance_days" SET "field_work_started_at" = "field_work_started_at"
     WHERE "tenant_id" = t AND "field_work_started_at" IS NOT NULL AND "deleted_at" IS NULL;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;
