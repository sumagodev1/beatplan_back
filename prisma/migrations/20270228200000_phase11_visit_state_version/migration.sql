-- Phase 11 (P11-C78): the state of a visit means what the visit's own workflow version says. Until now a phone's action
-- wrote the state of the newest version and left the visit on its old one, so a renamed state was in no category: neither
-- open nor done. Such a visit gets the version its state belongs to, only where exactly one version has that state; the
-- others stay as they are and are counted in a warning. The change marks the visit's day for the KPIs (trigger).
-- Running it twice changes nothing.
DO $$
DECLARE
  t record;
  fixed int;
  unclear int;
BEGIN
  FOR t IN SELECT "id" FROM "tenants" LOOP
    PERFORM set_config('app.current_tenant_id', t.id::text, true);
    CREATE TEMPORARY TABLE "visit_state_codes" ON COMMIT DROP AS
      SELECT DISTINCT w."version", s ->> 'code' AS code
        FROM "workflow_definitions" w, jsonb_array_elements(w."definition" -> 'states') s
       WHERE w."tenant_id" = t.id AND w."key" = 'visit';
    UPDATE "visits" v SET "workflow_version" = o.version
      FROM (SELECT code, min(version) AS version FROM "visit_state_codes" GROUP BY code HAVING count(*) = 1) o
     WHERE v."tenant_id" = t.id AND o.code = v."status" AND o.version <> v."workflow_version";
    GET DIAGNOSTICS fixed = ROW_COUNT;
    SELECT count(*) INTO unclear FROM "visits" v
     WHERE v."tenant_id" = t.id AND NOT EXISTS (
       SELECT 1 FROM "visit_state_codes" c WHERE c.version = v."workflow_version" AND c.code = v."status");
    IF fixed + unclear > 0 THEN
      RAISE WARNING 'visit states, organization %: % visits moved to the version of their state, % without a clear version',
        t.id, fixed, unclear;
    END IF;
    DROP TABLE "visit_state_codes";
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;
