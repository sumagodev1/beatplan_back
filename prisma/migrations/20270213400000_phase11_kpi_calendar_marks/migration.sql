-- Phase 11 B3c (PHASE11_CONTRACT §2.4, §2.6; coordinator 2026-12-29): changes of holidays, weekly offs, the default
-- calendar and the organization's status mark the KPI days they change. One range mark per change and organization
-- (only the stored days, worked off in short chunks by the facts job, P11-B44), never one mark per person: a holiday
-- for 5 000 people is one row here.

-- One range mark, written with the organization's own setting. Why SECURITY DEFINER: the triggers below fire for
-- changes made by the platform (tenant status, platform jobs) that run without an organization setting, and for the API
-- role inside one organization; the insert into kpi_range_marks (FORCE RLS) must work in both. The function sets the
-- setting to p_tenant for the insert (FORCE RLS also binds an owner without BYPASSRLS) and puts the caller's back.
-- Safety: fixed search_path (public, pg_temp), so no object of the caller's schema is used; EXECUTE is revoked from
-- PUBLIC and granted to nobody: only the trigger functions of this migration and the next (owned by the same role)
-- call it, with the tenant_id of the changed row, which RLS of the changed table has already checked. The API role
-- cannot call it, so a caller of organization A cannot make it mark B (spec phase11-kpi-b3c).
CREATE FUNCTION kpi_range_mark(p_tenant UUID, p_from DATE, p_to DATE, p_reason TEXT) RETURNS VOID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  prev TEXT := current_setting('app.current_tenant_id', true);
BEGIN
  IF p_tenant IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RETURN;
  END IF;
  PERFORM set_config('app.current_tenant_id', p_tenant::text, true);
  INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
  VALUES (p_tenant, NULL, p_from, p_to, true, p_reason);
  PERFORM set_config('app.current_tenant_id', COALESCE(prev, ''), true);
END $$;
REVOKE ALL ON FUNCTION kpi_range_mark(UUID, DATE, DATE, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION kpi_range_mark(UUID, DATE, DATE, TEXT) FROM beatplan_app;

-- The days a changed row touches, as (tenant_id, f, t); one function per table and operation, because a trigger
-- function may read only the transition tables its operation has (an INSERT has no old_rows). Each organization gets
-- one range mark per statement (min / max of its days), limited to 400 days back and to today.
-- holidays: the old and the new day of every changed holiday up to today (one range mark per day)
CREATE FUNCTION kpi_mark_holidays_ins() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT c.tenant_id, c.d FROM (SELECT n.tenant_id, n.date AS d FROM new_rows n) c WHERE c.d <= kpi_today(c.tenant_id) LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.d, r.d, 'holidays');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_holidays_del() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT c.tenant_id, c.d FROM (SELECT o.tenant_id, o.date AS d FROM old_rows o) c WHERE c.d <= kpi_today(c.tenant_id) LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.d, r.d, 'holidays');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_holidays_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT c.tenant_id, c.d FROM (SELECT x.tenant_id, x.d FROM old_rows o JOIN new_rows n ON n.id = o.id
               CROSS JOIN LATERAL (VALUES (o.tenant_id, o.date), (n.tenant_id, n.date)) x(tenant_id, d)
              WHERE (o.date, o.deleted_at, o.optional, o.calendar_id, o.territory_node_id) IS DISTINCT FROM (n.date, n.deleted_at, n.optional, n.calendar_id, n.territory_node_id)) c WHERE c.d <= kpi_today(c.tenant_id) LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.d, r.d, 'holidays');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_holidays_ins AFTER INSERT ON "holidays" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_holidays_ins();
CREATE TRIGGER kpi_mark_holidays_upd AFTER UPDATE ON "holidays" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_holidays_upd();
CREATE TRIGGER kpi_mark_holidays_del AFTER DELETE ON "holidays" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_holidays_del();

-- weekly offs: every day of the old and the new validity
CREATE FUNCTION kpi_mark_weekly_offs_ins() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT n.tenant_id, n.effective_from AS f, COALESCE(n.effective_to, '9999-12-31'::date) AS t FROM new_rows n) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'weekly_offs');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_weekly_offs_del() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT o.tenant_id, o.effective_from AS f, COALESCE(o.effective_to, '9999-12-31'::date) AS t FROM old_rows o) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'weekly_offs');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_weekly_offs_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT x.tenant_id, x.f, COALESCE(x.t, '9999-12-31'::date) AS t FROM old_rows o JOIN new_rows n ON n.id = o.id
                    CROSS JOIN LATERAL (VALUES (o.tenant_id, o.effective_from, o.effective_to),
                                               (n.tenant_id, n.effective_from, n.effective_to)) x(tenant_id, f, t)
                   WHERE (o.calendar_id, o.weekday, o.weeks, o.half_day, o.effective_from, o.effective_to) IS DISTINCT FROM (n.calendar_id, n.weekday, n.weeks, n.half_day, n.effective_from, n.effective_to)) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'weekly_offs');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_weekly_offs_ins AFTER INSERT ON "weekly_offs" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_weekly_offs_ins();
CREATE TRIGGER kpi_mark_weekly_offs_upd AFTER UPDATE ON "weekly_offs" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_weekly_offs_upd();
CREATE TRIGGER kpi_mark_weekly_offs_del AFTER DELETE ON "weekly_offs" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_weekly_offs_del();

-- the default calendar by period: from the (old and new) start of the period to today
CREATE FUNCTION kpi_mark_default_calendar_periods_ins() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT n.tenant_id, n.effective_from AS f, '9999-12-31'::date AS t FROM new_rows n) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'default_calendar');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_default_calendar_periods_del() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT o.tenant_id, o.effective_from AS f, '9999-12-31'::date AS t FROM old_rows o) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'default_calendar');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_default_calendar_periods_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT x.tenant_id, x.f, '9999-12-31'::date AS t FROM old_rows o JOIN new_rows n ON n.id = o.id
                    CROSS JOIN LATERAL (VALUES (o.tenant_id, o.effective_from), (n.tenant_id, n.effective_from)) x(tenant_id, f)
                   WHERE (o.calendar_id, o.effective_from) IS DISTINCT FROM (n.calendar_id, n.effective_from)) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'default_calendar');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_default_calendar_periods_ins AFTER INSERT ON "default_calendar_periods" REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_default_calendar_periods_ins();
CREATE TRIGGER kpi_mark_default_calendar_periods_upd AFTER UPDATE ON "default_calendar_periods" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_default_calendar_periods_upd();
CREATE TRIGGER kpi_mark_default_calendar_periods_del AFTER DELETE ON "default_calendar_periods" REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_default_calendar_periods_del();

-- a calendar that becomes (or stops being) the default, is switched off or deleted: everybody on it
CREATE FUNCTION kpi_mark_calendars_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT n.tenant_id, DATE '1900-01-01' AS f, '9999-12-31'::date AS t FROM old_rows o JOIN new_rows n ON n.id = o.id
                   WHERE (o.is_default, o.active, o.deleted_at) IS DISTINCT FROM (n.is_default, n.active, n.deleted_at)) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'calendars');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_calendars_upd AFTER UPDATE ON "calendars" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_calendars_upd();

