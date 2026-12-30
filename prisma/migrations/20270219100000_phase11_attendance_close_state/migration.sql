-- Phase 11 B3e (PHASE11_CONTRACT §2.6 "Day close that catches up"): how far the attendance days of an organization are
-- closed, which days wait for the phones after a stop of the server, and from which day a changed calendar has to be
-- worked into rows that are already written. No row = nothing known: the job starts 4 days before today.
CREATE TABLE "attendance_close_state" (
    "tenant_id" UUID NOT NULL,
    "closed_through" DATE,
    "day_rows" INTEGER NOT NULL DEFAULT 0,
    "last_run_at" TIMESTAMPTZ(3),
    "wait_from" DATE,
    "wait_to" DATE,
    "wait_until" TIMESTAMPTZ(3),
    "module_off_through" DATE,
    "refresh_from" DATE,
    "refresh_rev" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "attendance_close_state_pkey" PRIMARY KEY ("tenant_id")
);
ALTER TABLE "attendance_close_state" ADD CONSTRAINT "attendance_close_state_tenant_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attendance_close_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_close_state" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "attendance_close_state"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE DELETE ON TABLE "attendance_close_state" FROM beatplan_app;
GRANT SELECT, INSERT, UPDATE ON TABLE "attendance_close_state" TO beatplan_app;

-- A calendar changed for a day that may be closed already: remember the first such day, in the same transaction.
-- `refresh_rev` tells the job that a change came in while it worked.
-- Each function has its own search_path (P11-B81): 20270220100000 sets it for all functions, but it has already run on
-- a database that gets this file later.
CREATE FUNCTION attendance_refresh_from(p_tenant UUID, p_day DATE) RETURNS VOID LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$
  INSERT INTO attendance_close_state AS s (tenant_id, refresh_from, refresh_rev)
  SELECT p_tenant, p_day, 1 WHERE p_day <= kpi_today(p_tenant)
  ON CONFLICT (tenant_id) DO UPDATE
     SET refresh_from = LEAST(s.refresh_from, EXCLUDED.refresh_from), refresh_rev = s.refresh_rev + 1, updated_at = now();
$$;

-- Holidays, weekly offs, the default calendar and calendars: the triggers of 20270213400000 already work out which past
-- days a change touches and write them as a range mark for everybody. The register follows the same marks, so the
-- register and the KPIs can never disagree about them, whoever writes (screen, import, a later job).
CREATE FUNCTION attendance_refresh_calendar() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM attendance_refresh_from(n.tenant_id, min(n.from_day)) FROM new_rows n
    WHERE n.reason IN ('holidays', 'weekly_offs', 'default_calendar', 'calendars') GROUP BY n.tenant_id;
  RETURN NULL;
END $$;
CREATE TRIGGER attendance_refresh_calendar_ins AFTER INSERT ON "kpi_range_marks" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION attendance_refresh_calendar();

-- The calendar of one person (screen, employee import, transfer): marked per person and day, so it has its own trigger.
CREATE FUNCTION attendance_refresh_person_calendar() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM attendance_refresh_from(n.tenant_id, min(n.effective_from)) FROM new_rows n GROUP BY n.tenant_id;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM attendance_refresh_from(o.tenant_id, min(o.effective_from)) FROM old_rows o GROUP BY o.tenant_id;
  ELSE
    -- only the end moved (a new calendar from today ends the old one yesterday): the days up to the earlier end are the
    -- same as before; at least one of the two ends is a day, or nothing would have changed
    PERFORM attendance_refresh_from(n.tenant_id, min(
        CASE WHEN (o.user_id, o.calendar_id, o.effective_from) IS NOT DISTINCT FROM (n.user_id, n.calendar_id, n.effective_from)
             THEN LEAST(o.effective_to, n.effective_to) + 1
             ELSE LEAST(o.effective_from, n.effective_from) END))
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     WHERE (o.user_id, o.calendar_id, o.effective_from, o.effective_to)
           IS DISTINCT FROM (n.user_id, n.calendar_id, n.effective_from, n.effective_to)
     GROUP BY n.tenant_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER attendance_refresh_person_calendar_ins AFTER INSERT ON "employee_calendars"
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION attendance_refresh_person_calendar();
CREATE TRIGGER attendance_refresh_person_calendar_upd AFTER UPDATE ON "employee_calendars"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION attendance_refresh_person_calendar();
CREATE TRIGGER attendance_refresh_person_calendar_del AFTER DELETE ON "employee_calendars"
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION attendance_refresh_person_calendar();
