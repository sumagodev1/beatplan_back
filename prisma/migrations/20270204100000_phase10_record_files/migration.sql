-- Phase 10 (web builder review): files named in custom entity record values (photo / file / signature fields,
-- repeats included) are linked to their record, so access follows the record's own view permission + data scope.
-- Back-fill for records written before: a file is linked only when it is unambiguous (named by exactly one live record),
-- not attached elsewhere, usable, of a purpose that may belong to a record, and uploaded by the record's last writer
-- (security audit L9: before Phase 10 any file id could be typed into the values). Anything else stays as it was (the uploader keeps access; review M5: such files are protected from the
-- orphan clean-up by entity_record_files, next migration). Idempotent: linked files have a parent.
-- Review (lock time): runs organization by organization under the tenant policy — no ALTER TABLE, so no ACCESS
-- EXCLUSIVE lock on file_metadata / entity_records; only the updated file rows are locked until commit.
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
    ),
    named AS (
      SELECT w.tenant_id, w.record_id, lower(x.s)::uuid AS file_id
        FROM walk w
       CROSS JOIN LATERAL jsonb_array_elements_text(
               CASE jsonb_typeof(w.val) WHEN 'array' THEN w.val WHEN 'string' THEN jsonb_build_array(w.val)
                    ELSE '[]'::jsonb END) AS x(s)
       WHERE w.fdef ->> 'type' IN ('photo', 'file', 'signature')
         AND x.s ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ),
    single AS (
      SELECT tenant_id, file_id, (array_agg(DISTINCT record_id))[1] AS record_id
        FROM named GROUP BY tenant_id, file_id HAVING count(DISTINCT record_id) = 1
    )
    UPDATE "file_metadata" m
       SET parent_type = 'entity_record', parent_id = s.record_id
      FROM single s
      JOIN entity_records r ON r.id = s.record_id
      JOIN file_purposes p ON TRUE
     WHERE m.id = s.file_id AND m.tenant_id = s.tenant_id
       AND m.parent_id IS NULL AND m.deleted_at IS NULL
       AND m.status NOT IN ('REJECTED', 'QUARANTINED', 'DELETED')
       AND p.key = m.purpose AND 'entity_record' = ANY (p.parent_types)
       -- security audit L9: values were not checked against the writer before Phase 10, so only the record's last
       -- writer's own files are linked (the person who saved the values last kept that file in them)
       AND m.owner_user_id = COALESCE(r.updated_by, r.created_by);
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;
