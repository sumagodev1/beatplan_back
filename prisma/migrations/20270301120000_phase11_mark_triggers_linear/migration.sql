-- P11-B113: the triggers that note which days of whom must be calculated again compared the rows before and after a
-- change with a join. PL/pgSQL keeps the plan of its first run for the connection: made for one row, it compared every
-- row with every row later (publishing 10,000 items: 100 million comparisons, 44 of 47 seconds).
-- A FULL JOIN can only be a hash or merge join, whatever number of rows was expected; an UPDATE has every id on both
-- sides, so the result is the same (only an UPDATE that changes an id would differ; nothing does that). A condition or join on one side alone would turn it back into an ordinary join:
-- such statements compare in a materialized step first. Test: phase11-mark-triggers-linear.
-- Generated from the last definition of each function; nothing else is changed. CREATE OR REPLACE forgets the
-- search_path that 20270220100000 gave them, so each one carries it here (P11-B81).

CREATE OR REPLACE FUNCTION attendance_refresh_person_calendar() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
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
      FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
     WHERE (o.user_id, o.calendar_id, o.effective_from, o.effective_to)
           IS DISTINCT FROM (n.user_id, n.calendar_id, n.effective_from, n.effective_to)
     GROUP BY n.tenant_id;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_approval_requests() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.requester_user_id, (r.decided_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'approval_requests' FROM (
          SELECT n.id, n.tenant_id, n.requester_user_id, n.decided_at FROM new_rows n) r
     WHERE r.requester_user_id IS NOT NULL AND r.decided_at IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.requester_user_id, (r.decided_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'approval_requests' FROM (
          SELECT o.id, o.tenant_id, o.requester_user_id, o.decided_at FROM old_rows o) r
     WHERE r.requester_user_id IS NOT NULL AND r.decided_at IS NOT NULL;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.id AS o_id, o.tenant_id AS o_tenant_id, o.requester_user_id AS o_requester_user_id, o.decided_at AS o_decided_at,
             n.id AS n_id, n.tenant_id AS n_tenant_id, n.requester_user_id AS n_requester_user_id, n.decided_at AS n_decided_at
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.requester_user_id, o.decided_at, o.status::text, o.created_at)
             IS DISTINCT FROM (n.requester_user_id, n.decided_at, n.status::text, n.created_at))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.requester_user_id, (r.decided_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'approval_requests' FROM (
          SELECT p.o_id AS id, p.o_tenant_id AS tenant_id, p.o_requester_user_id AS requester_user_id, p.o_decided_at AS decided_at FROM p
          UNION ALL
          SELECT p.n_id, p.n_tenant_id, p.n_requester_user_id, p.n_decided_at FROM p) r
     WHERE r.requester_user_id IS NOT NULL AND r.decided_at IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_attendance_days() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, n.date, 'attendance_days' FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT o.tenant_id, o.user_id, o.date, 'attendance_days' FROM old_rows o;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.user_id, x.d, 'attendance_days'
      FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
     CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id, o.date), (n.tenant_id, n.user_id, n.date)) AS x(tenant_id, user_id, d)
     WHERE (o.user_id, o.date, o.check_in_at, o.check_out_at, o.status_code, o.status_codes, o.source, o.note,
            o.late_minutes, o.early_exit_minutes, o.worked_minutes, o.field_work_started_at, o.deleted_at)
           IS DISTINCT FROM
           (n.user_id, n.date, n.check_in_at, n.check_out_at, n.status_code, n.status_codes, n.source, n.note,
            n.late_minutes, n.early_exit_minutes, n.worked_minutes, n.field_work_started_at, n.deleted_at);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_calendars_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT n.tenant_id, DATE '1900-01-01' AS f, '9999-12-31'::date AS t FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
                   WHERE (o.is_default, o.active, o.deleted_at) IS DISTINCT FROM (n.is_default, n.active, n.deleted_at)) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'calendars');
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_customer_periods() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  WITH x AS MATERIALIZED (
    SELECT n.tenant_id, min(n.created_at) AS at
      FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
     WHERE o.deleted_at IS DISTINCT FROM n.deleted_at
     GROUP BY n.tenant_id)
  INSERT INTO kpi_period_marks (tenant_id, period_id)
  SELECT x.tenant_id, pp.id
    FROM x JOIN planning_periods pp ON pp.tenant_id = x.tenant_id AND pp.kind IN ('WEEK', 'MONTH')
         AND pp.end_date >= (x.at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = x.tenant_id), 'UTC'))::date
         AND pp.start_date <= kpi_today(x.tenant_id);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_customers() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.created_by, (r.created_at AT TIME ZONE t.timezone)::date, 'customers'
      FROM new_rows r JOIN tenants t ON t.id = r.tenant_id WHERE r.created_by IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.created_by, (r.created_at AT TIME ZONE t.timezone)::date, 'customers'
      FROM old_rows r JOIN tenants t ON t.id = r.tenant_id WHERE r.created_by IS NOT NULL;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.id, o.tenant_id, o.created_by, o.created_at, n.id AS n_id, n.tenant_id AS n_tenant_id,
             n.created_by AS n_created_by, n.created_at AS n_created_at
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.created_by, o.created_at, o.verification_status, o.deleted_at)
             IS DISTINCT FROM (n.created_by, n.created_at, n.verification_status, n.deleted_at))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.created_by, x.d, 'customers'
      FROM p JOIN tenants t ON t.id = p.n_tenant_id
     CROSS JOIN LATERAL (
       SELECT p.tenant_id, p.created_by, (p.created_at AT TIME ZONE t.timezone)::date
       UNION ALL SELECT p.n_tenant_id, p.n_created_by, (p.n_created_at AT TIME ZONE t.timezone)::date
       UNION ALL SELECT p.n_tenant_id, p.n_created_by, (min(h.created_at) AT TIME ZONE t.timezone)::date
         FROM customer_history h WHERE h.customer_id = p.n_id AND h.action = 'VERIFIED'
       UNION ALL SELECT p.tenant_id, p.created_by, (min(h.created_at) AT TIME ZONE t.timezone)::date
         FROM customer_history h WHERE h.customer_id = p.id AND h.action = 'VERIFIED') AS x(tenant_id, created_by, d)
     WHERE x.created_by IS NOT NULL AND x.d IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_default_calendar_periods_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT x.tenant_id, x.f, '9999-12-31'::date AS t FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
                    CROSS JOIN LATERAL (VALUES (o.tenant_id, o.effective_from), (n.tenant_id, n.effective_from)) x(tenant_id, f)
                   WHERE (o.calendar_id, o.effective_from) IS DISTINCT FROM (n.calendar_id, n.effective_from)) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'default_calendar');
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_employee_calendars() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'employee_calendars' FROM (
          SELECT n.id, n.tenant_id, n.user_id, n.effective_from, n.effective_to FROM new_rows n) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, kpi_today(r.tenant_id)), kpi_today(r.tenant_id)),
                                        INTERVAL '1 day') d;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'employee_calendars' FROM (
          SELECT o.id, o.tenant_id, o.user_id, o.effective_from, o.effective_to FROM old_rows o) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, kpi_today(r.tenant_id)), kpi_today(r.tenant_id)),
                                        INTERVAL '1 day') d;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.id AS o_id, o.tenant_id AS o_tenant_id, o.user_id AS o_user_id, o.effective_from AS o_effective_from, o.effective_to AS o_effective_to,
             n.id AS n_id, n.tenant_id AS n_tenant_id, n.user_id AS n_user_id, n.effective_from AS n_effective_from, n.effective_to AS n_effective_to
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.user_id, o.calendar_id, o.effective_from, o.effective_to)
             IS DISTINCT FROM (n.user_id, n.calendar_id, n.effective_from, n.effective_to))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'employee_calendars' FROM (
          SELECT p.o_id AS id, p.o_tenant_id AS tenant_id, p.o_user_id AS user_id, p.o_effective_from AS effective_from, p.o_effective_to AS effective_to FROM p
          UNION ALL
          SELECT p.n_id, p.n_tenant_id, p.n_user_id, p.n_effective_from, p.n_effective_to FROM p) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, kpi_today(r.tenant_id)), kpi_today(r.tenant_id)),
                                        INTERVAL '1 day') d;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_employee_profiles() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    WITH p AS MATERIALIZED (
      SELECT n.tenant_id, n.user_id, o.joining_date AS o_joining, n.joining_date AS n_joining
        FROM old_rows o FULL JOIN new_rows n ON n.tenant_id = o.tenant_id AND n.user_id = o.user_id
       WHERE o.joining_date IS DISTINCT FROM n.joining_date)
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT p.tenant_id, p.user_id, d::date, 'employee_profiles'
      FROM p
     CROSS JOIN LATERAL generate_series(
             GREATEST(LEAST(COALESCE(p.o_joining, p.n_joining), COALESCE(p.n_joining, p.o_joining)),
                      kpi_today(p.tenant_id) - 400),
             LEAST(GREATEST(COALESCE(p.o_joining, p.n_joining), COALESCE(p.n_joining, p.o_joining)),
                   kpi_today(p.tenant_id)), INTERVAL '1 day') d
     WHERE p.user_id IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_expense_claims() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, i.date, 'expense_claims' FROM (
          SELECT n.id, n.tenant_id, n.user_id FROM new_rows n) r
      JOIN expense_items i ON i.claim_id = r.id;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, i.date, 'expense_claims' FROM (
          SELECT o.id, o.tenant_id, o.user_id FROM old_rows o) r
      JOIN expense_items i ON i.claim_id = r.id;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.id AS o_id, o.tenant_id AS o_tenant_id, o.user_id AS o_user_id,
             n.id AS n_id, n.tenant_id AS n_tenant_id, n.user_id AS n_user_id
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.user_id, o.status, o.workflow_version, o.decided_at, o.approved_amount, o.deleted_at)
             IS DISTINCT FROM (n.user_id, n.status, n.workflow_version, n.decided_at, n.approved_amount, n.deleted_at))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, i.date, 'expense_claims' FROM (
          SELECT p.o_id AS id, p.o_tenant_id AS tenant_id, p.o_user_id AS user_id FROM p
          UNION ALL
          SELECT p.n_id, p.n_tenant_id, p.n_user_id FROM p) r
      JOIN expense_items i ON i.claim_id = r.id;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_expense_items() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, c.user_id, r.date, 'expense_items' FROM (
          SELECT n.id, n.tenant_id, n.claim_id, n.date FROM new_rows n) r
      JOIN expense_claims c ON c.id = r.claim_id;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, c.user_id, r.date, 'expense_items' FROM (
          SELECT o.id, o.tenant_id, o.claim_id, o.date FROM old_rows o) r
      JOIN expense_claims c ON c.id = r.claim_id;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.id AS o_id, o.tenant_id AS o_tenant_id, o.claim_id AS o_claim_id, o.date AS o_date,
             n.id AS n_id, n.tenant_id AS n_tenant_id, n.claim_id AS n_claim_id, n.date AS n_date
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.claim_id, o.date, o.amount, o.approved_amount)
             IS DISTINCT FROM (n.claim_id, n.date, n.amount, n.approved_amount))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, c.user_id, r.date, 'expense_items' FROM (
          SELECT p.o_id AS id, p.o_tenant_id AS tenant_id, p.o_claim_id AS claim_id, p.o_date AS date FROM p
          UNION ALL
          SELECT p.n_id, p.n_tenant_id, p.n_claim_id, p.n_date FROM p) r
      JOIN expense_claims c ON c.id = r.claim_id;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_holidays_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT c.tenant_id, c.d FROM (SELECT x.tenant_id, x.d FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
               CROSS JOIN LATERAL (VALUES (o.tenant_id, o.date), (n.tenant_id, n.date)) x(tenant_id, d)
              WHERE (o.date, o.deleted_at, o.optional, o.calendar_id, o.territory_node_id) IS DISTINCT FROM (n.date, n.deleted_at, n.optional, n.calendar_id, n.territory_node_id)) c WHERE c.d <= kpi_today(c.tenant_id) LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.d, r.d, 'holidays');
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_leave_requests() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'leave_requests' FROM (
          SELECT n.id, n.tenant_id, n.user_id, n.from_date, n.to_date FROM new_rows n) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.from_date, r.to_date - 400), r.to_date, INTERVAL '1 day') d;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'leave_requests' FROM (
          SELECT o.id, o.tenant_id, o.user_id, o.from_date, o.to_date FROM old_rows o) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.from_date, r.to_date - 400), r.to_date, INTERVAL '1 day') d;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.id AS o_id, o.tenant_id AS o_tenant_id, o.user_id AS o_user_id, o.from_date AS o_from_date, o.to_date AS o_to_date,
             n.id AS n_id, n.tenant_id AS n_tenant_id, n.user_id AS n_user_id, n.from_date AS n_from_date, n.to_date AS n_to_date
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.user_id, o.from_date, o.to_date, o.from_half, o.to_half, o.status, o.day_list::text)
             IS DISTINCT FROM (n.user_id, n.from_date, n.to_date, n.from_half, n.to_half, n.status, n.day_list::text))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'leave_requests' FROM (
          SELECT p.o_id AS id, p.o_tenant_id AS tenant_id, p.o_user_id AS user_id, p.o_from_date AS from_date, p.o_to_date AS to_date FROM p
          UNION ALL
          SELECT p.n_id, p.n_tenant_id, p.n_user_id, p.n_from_date, p.n_to_date FROM p) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.from_date, r.to_date - 400), r.to_date, INTERVAL '1 day') d;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_location_daily_summaries() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, n.date, 'location_daily_summaries' FROM new_rows n
     WHERE NOT EXISTS (SELECT 1 FROM kpi_daily_facts f WHERE f.tenant_id = n.tenant_id AND f.user_id = n.user_id
                          AND f.date = n.date AND f.edition = 'LIVE' AND f.distance_km = round(n.distance_km::numeric, 3));
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, n.date, 'location_daily_summaries'
      FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
     WHERE o.distance_km IS DISTINCT FROM n.distance_km;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_master_values() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT DISTINCT n.tenant_id FROM new_rows n LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'masters');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT DISTINCT o.tenant_id FROM old_rows o LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'masters');
    END LOOP;
  ELSE
    FOR r IN SELECT DISTINCT n.tenant_id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
              WHERE (o.code, o.active, o.metadata, o.parent_value_id, o.deleted_at, o.list_id)
                    IS DISTINCT FROM (n.code, n.active, n.metadata, n.parent_value_id, n.deleted_at, n.list_id) LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'masters');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_node_user_assignments() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'node_user_assignments'
      FROM new_rows r
     CROSS JOIN LATERAL (SELECT GREATEST(kpi_today(r.tenant_id), COALESCE(kpi_last_fact_day(r.tenant_id, r.user_id),
                                kpi_today(r.tenant_id))) AS last) l
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, l.last), l.last), INTERVAL '1 day') d;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'node_user_assignments'
      FROM old_rows r
     CROSS JOIN LATERAL (SELECT GREATEST(kpi_today(r.tenant_id), COALESCE(kpi_last_fact_day(r.tenant_id, r.user_id),
                                kpi_today(r.tenant_id))) AS last) l
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, l.last), l.last), INTERVAL '1 day') d;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.tenant_id AS o_tenant, o.user_id AS o_user, o.effective_from AS o_from, o.effective_to AS o_to,
             n.tenant_id AS n_tenant, n.user_id AS n_user, n.effective_from AS n_from, n.effective_to AS n_to,
             (o.user_id, o.tree_key, o.node_id, o.is_primary)
               IS DISTINCT FROM (n.user_id, n.tree_key, n.node_id, n.is_primary) AS moved
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.user_id, o.tree_key, o.node_id, o.is_primary, o.effective_from, o.effective_to)
             IS DISTINCT FROM (n.user_id, n.tree_key, n.node_id, n.is_primary, n.effective_from, n.effective_to))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.user_id, d::date, 'node_user_assignments'
      FROM p
     CROSS JOIN LATERAL (VALUES (p.o_tenant, p.o_user), (p.n_tenant, p.n_user)) AS x(tenant_id, user_id)
     CROSS JOIN LATERAL (SELECT GREATEST(kpi_today(x.tenant_id), COALESCE(kpi_last_fact_day(x.tenant_id, x.user_id),
                                kpi_today(x.tenant_id))) AS last) l
     CROSS JOIN LATERAL generate_series(
             GREATEST(LEAST(p.o_from, p.n_from), kpi_today(p.n_tenant) - 400),
             LEAST(GREATEST(COALESCE(p.o_to, l.last), COALESCE(p.n_to, l.last)), l.last),
             INTERVAL '1 day') d
     WHERE p.moved OR ((d::date BETWEEN p.o_from AND COALESCE(p.o_to, 'infinity'::date))
                       <> (d::date BETWEEN p.n_from AND COALESCE(p.n_to, 'infinity'::date)));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_plan_items() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  ids UUID[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    WITH ch AS (
      SELECT x.* FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id, o.date, o.visit_id, o.origin_item_id),
                                  (n.tenant_id, n.user_id, n.date, n.visit_id, n.origin_item_id))
             AS x(tenant_id, user_id, date, visit_id, origin_item_id)
       WHERE (o.state, o.date, o.user_id, o.deleted_at, o.item_type, o.plan_id, o.visit_id, o.origin_item_id,
              o.source_item_id)
             IS DISTINCT FROM
             (n.state, n.date, n.user_id, n.deleted_at, n.item_type, n.plan_id, n.visit_id, n.origin_item_id,
              n.source_item_id))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM ch r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM ch r JOIN visits v ON v.id = r.visit_id;
    SELECT array_agg(DISTINCT x) INTO ids FROM (
      SELECT n.id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.state, o.date, o.user_id, o.deleted_at, o.item_type, o.plan_id, o.visit_id, o.origin_item_id,
              o.source_item_id)
             IS DISTINCT FROM
             (n.state, n.date, n.user_id, n.deleted_at, n.item_type, n.plan_id, n.visit_id, n.origin_item_id,
              n.source_item_id)
      UNION ALL SELECT o.origin_item_id FROM old_rows o WHERE o.origin_item_id IS NOT NULL) s(x);
  ELSIF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM new_rows r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM new_rows r JOIN visits v ON v.id = r.visit_id;
    SELECT array_agg(DISTINCT r.id) INTO ids FROM new_rows r;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM old_rows r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM old_rows r JOIN visits v ON v.id = r.visit_id;
    -- the deleted rows are gone: their origins (the rest of each chain)
    SELECT array_agg(DISTINCT r.origin_item_id) INTO ids FROM old_rows r WHERE r.origin_item_id IS NOT NULL;
  END IF;
  IF ids IS NOT NULL THEN
    PERFORM kpi_mark_item_chains(ids, 'plan_items');
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_plans() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  ids UUID[];
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NULL; -- a new plan has no items yet; deleted items mark themselves
  END IF;
  WITH p AS MATERIALIZED (
    SELECT n.id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
     WHERE (o.status, o.workflow_version, o.deleted_at, o.live, o.kind, o.origin, o.owner_user_id, o.period_id)
           IS DISTINCT FROM
           (n.status, n.workflow_version, n.deleted_at, n.live, n.kind, n.origin, n.owner_user_id, n.period_id))
  SELECT array_agg(i.id) INTO ids FROM p JOIN plan_items i ON i.plan_id = p.id;
  IF ids IS NOT NULL THEN
    PERFORM kpi_mark_item_chains(ids, 'plans');
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_role_policy_overrides() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT DISTINCT n.tenant_id FROM new_rows n LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT DISTINCT o.tenant_id FROM old_rows o LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  ELSE
    FOR r IN SELECT DISTINCT n.tenant_id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
              WHERE (o.policy, o.role_id) IS DISTINCT FROM (n.policy, n.role_id) LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_roles() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT n.tenant_id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
            WHERE (o.permission_keys, o.status, o.deleted_at) IS DISTINCT FROM (n.permission_keys, n.status, n.deleted_at) LOOP
    PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'roles');
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_tasks() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.assignee_user_id, (r.due_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'tasks' FROM (
          SELECT n.id, n.tenant_id, n.assignee_user_id, n.due_at FROM new_rows n) r
     WHERE r.assignee_user_id IS NOT NULL AND r.due_at IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.assignee_user_id, (r.due_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'tasks' FROM (
          SELECT o.id, o.tenant_id, o.assignee_user_id, o.due_at FROM old_rows o) r
     WHERE r.assignee_user_id IS NOT NULL AND r.due_at IS NOT NULL;
  ELSE
    WITH p AS MATERIALIZED (
      SELECT o.id AS o_id, o.tenant_id AS o_tenant_id, o.assignee_user_id AS o_assignee_user_id, o.due_at AS o_due_at,
             n.id AS n_id, n.tenant_id AS n_tenant_id, n.assignee_user_id AS n_assignee_user_id, n.due_at AS n_due_at
        FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE (o.assignee_user_id, o.due_at, o.status, o.workflow_version, o.closed_at, o.deleted_at)
             IS DISTINCT FROM (n.assignee_user_id, n.due_at, n.status, n.workflow_version, n.closed_at, n.deleted_at))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.assignee_user_id, (r.due_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'tasks' FROM (
          SELECT p.o_id AS id, p.o_tenant_id AS tenant_id, p.o_assignee_user_id AS assignee_user_id, p.o_due_at AS due_at FROM p
          UNION ALL
          SELECT p.n_id, p.n_tenant_id, p.n_assignee_user_id, p.n_due_at FROM p) r
     WHERE r.assignee_user_id IS NOT NULL AND r.due_at IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_tenant_policy() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT n.id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
            WHERE o.policy_settings IS DISTINCT FROM n.policy_settings LOOP
    PERFORM kpi_range_mark(r.id, kpi_today(r.id) - 1, kpi_today(r.id), 'policy');
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_tenants() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT n.id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
            WHERE o.timezone IS DISTINCT FROM n.timezone LOOP
    PERFORM kpi_mark_all_stored(r.id, 'timezone');
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_user_policy_overrides() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT n.tenant_id, array_agg(DISTINCT n.user_id) AS users FROM new_rows n GROUP BY n.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'policy');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT o.tenant_id, array_agg(DISTINCT o.user_id) AS users FROM old_rows o GROUP BY o.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'policy');
    END LOOP;
  ELSE
    FOR r IN SELECT x.tenant_id, array_agg(DISTINCT x.user_id) AS users
               FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
              CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) x(tenant_id, user_id)
              WHERE (o.policy, o.user_id) IS DISTINCT FROM (n.policy, n.user_id)
              GROUP BY x.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'policy');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_user_roles() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT n.tenant_id, array_agg(DISTINCT n.user_id) AS users FROM new_rows n GROUP BY n.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'roles');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT o.tenant_id, array_agg(DISTINCT o.user_id) AS users FROM old_rows o GROUP BY o.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'roles');
    END LOOP;
  ELSE
    FOR r IN SELECT x.tenant_id, array_agg(DISTINCT x.user_id) AS users
               FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
              CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) x(tenant_id, user_id)
              WHERE (o.user_id, o.role_id) IS DISTINCT FROM (n.user_id, n.role_id)
              GROUP BY x.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'roles');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_users() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    WITH p AS MATERIALIZED (
      SELECT n.tenant_id, n.id FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
       WHERE o.status IS DISTINCT FROM n.status)
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT p.tenant_id, p.id, kpi_today(p.tenant_id), 'users' FROM p WHERE p.tenant_id IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_visits() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, n.planned_date, 'visits' FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT o.tenant_id, o.user_id, o.planned_date, 'visits' FROM old_rows o;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.user_id, x.d, 'visits'
      FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
     CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id, o.planned_date), (n.tenant_id, n.user_id, n.planned_date))
           AS x(tenant_id, user_id, d)
     WHERE (o.status, o.workflow_version, o.planned_date, o.user_id, o.productive, o.outcome, o.flags, o.deleted_at)
           IS DISTINCT FROM
           (n.status, n.workflow_version, n.planned_date, n.user_id, n.productive, n.outcome, n.flags, n.deleted_at);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_weekly_offs_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT c.tenant_id, GREATEST(min(c.f), kpi_today(c.tenant_id) - 400) AS f,
                  LEAST(max(c.t), kpi_today(c.tenant_id)) AS t
             FROM (SELECT x.tenant_id, x.f, COALESCE(x.t, '9999-12-31'::date) AS t FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
                    CROSS JOIN LATERAL (VALUES (o.tenant_id, o.effective_from, o.effective_to),
                                               (n.tenant_id, n.effective_from, n.effective_to)) x(tenant_id, f, t)
                   WHERE (o.calendar_id, o.weekday, o.weeks, o.half_day, o.effective_from, o.effective_to) IS DISTINCT FROM (n.calendar_id, n.weekday, n.weeks, n.half_day, n.effective_from, n.effective_to)) c GROUP BY c.tenant_id LOOP
    PERFORM kpi_range_mark(r.tenant_id, r.f, r.t, 'weekly_offs');
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_workflow_definitions_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN WITH p AS MATERIALIZED (
             SELECT n.tenant_id, n.key, n.is_published FROM old_rows o FULL JOIN new_rows n ON n.id = o.id
              WHERE (o.definition::text, o.is_published) IS DISTINCT FROM (n.definition::text, n.is_published))
           SELECT DISTINCT p.tenant_id FROM p
            WHERE p.is_published AND p.key IN ('visit', 'plan', 'task', 'expense_claim', 'customer_verification') LOOP
    PERFORM kpi_mark_all_stored(r.tenant_id, 'workflow');
  END LOOP;
  RETURN NULL;
END $$;
