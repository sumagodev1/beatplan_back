-- Phase 11 B3c (PHASE11_CONTRACT §2.4, decided 2026-12-29): a change of the organization's status marks the days
-- it may make (or stop making) suspended as a whole; one range mark (kpi_range_mark, migration kpi_calendar_marks).
-- the organization's status (§2.4: a day suspended as a whole is no working day): from the day on which the status
-- that just ended began, in organization time, to today
CREATE FUNCTION kpi_mark_tenant_status_history_ins() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT n.tenant_id,
                         ((COALESCE((SELECT max(h.created_at) FROM tenant_status_history h
                                      WHERE h.tenant_id = n.tenant_id AND h.created_at < n.created_at), n.created_at))
                          AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = n.tenant_id), 'UTC'))::date AS f,
                         '9999-12-31'::date AS t
                    FROM new_rows n WHERE n.from_status IS DISTINCT FROM n.to_status) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'tenant_status');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_tenant_status_history_ins AFTER INSERT ON "tenant_status_history" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_tenant_status_history_ins();
