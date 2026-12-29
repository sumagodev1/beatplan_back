-- Phase 11 B3b review W3: kpi_dirty_marks_tenant_id_idx (tenant_id, id) is no longer used. The oldest open marks are
-- found through the two partial indexes (fresh / range, review P11-B44, same columns); a request reads its people's
-- marks and a chunk deletes its pairs through (tenant_id, user_id, date), which also serves a scan of one
-- organization (rollover of the set-aside marks, counts). One index less to write for every mark.
DROP INDEX IF EXISTS "kpi_dirty_marks_tenant_id_idx";
