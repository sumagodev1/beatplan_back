-- Phase 10 review M5 / security audit M3: files still named in a live custom record are never deleted by the orphan
-- clean-up, and the orphan age starts when a file is detached (not when it was uploaded).
-- 1. entity_record_files: every file id named in a record's photo / file / signature values (repeats included),
--    kept by the records service on create / update; read by FilesService.removeOrphans. FORCE RLS.
CREATE TABLE IF NOT EXISTS "entity_record_files" (
  "tenant_id" UUID NOT NULL,
  "record_id" UUID NOT NULL,
  "file_id" UUID NOT NULL,
  CONSTRAINT "entity_record_files_pkey" PRIMARY KEY ("tenant_id", "record_id", "file_id")
);
CREATE INDEX IF NOT EXISTS "entity_record_files_file_idx" ON "entity_record_files"("tenant_id", "file_id");
ALTER TABLE "entity_record_files" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "entity_record_files" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "entity_record_files";
CREATE POLICY tenant_isolation_policy ON "entity_record_files"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, DELETE ON "entity_record_files" TO beatplan_app;

-- 2. detached_at: when a file lost its record (value removed, record deleted, receipt dropped); NULL = never attached
--    or attached. Nullable without default: no table rewrite.
ALTER TABLE "file_metadata" ADD COLUMN IF NOT EXISTS "detached_at" TIMESTAMPTZ(3);

-- 3. Back-fill the references of existing records, organization by organization under the tenant policy (no ALTER
--    TABLE lock on the record / file tables). Idempotent (ON CONFLICT DO NOTHING).
DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    WITH RECURSIVE walk (tenant_id, record_id, fdef, val) AS (
      SELECT r.tenant_id, r.id, f.def, r.data -> (f.def ->> 'key')
        FROM entity_records r
        JOIN dynamic_entity_versions v
          ON v.tenant_id = r.tenant_id AND v.entity_key = r.entity_key AND v.version = r.entity_version
       CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(v.definition -> 'schema' -> 'fields') = 'array'
                    THEN v.definition -> 'schema' -> 'fields' ELSE '[]'::jsonb END) AS f(def)
       WHERE r.tenant_id = t AND r.deleted_at IS NULL
      UNION ALL
      SELECT w.tenant_id, w.record_id, sf.def, rw.v -> (sf.def ->> 'key')
        FROM walk w
       CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN w.fdef ->> 'type' = 'repeat' AND jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::jsonb END)
               AS rw(v)
       CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(w.fdef -> 'fields') = 'array' THEN w.fdef -> 'fields' ELSE '[]'::jsonb END) AS sf(def)
       WHERE jsonb_typeof(rw.v) = 'object'
    )
    INSERT INTO entity_record_files (tenant_id, record_id, file_id)
    SELECT DISTINCT w.tenant_id, w.record_id, lower(x.s)::uuid
      FROM walk w
     CROSS JOIN LATERAL jsonb_array_elements_text(
             CASE jsonb_typeof(w.val) WHEN 'array' THEN w.val WHEN 'string' THEN jsonb_build_array(w.val)
                  ELSE '[]'::jsonb END) AS x(s)
     WHERE w.fdef ->> 'type' IN ('photo', 'file', 'signature')
       AND x.s ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;
