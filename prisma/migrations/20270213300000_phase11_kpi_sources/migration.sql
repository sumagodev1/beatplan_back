-- Phase 11 B3c — the other sources of the daily facts (PHASE11_CONTRACT §2.4, §2.6 v2.3): attendance, leave, tasks,
-- approvals, claims, GPS. Mark triggers for their tables, the stored tracking rule of a day, approval minutes with
-- 3 decimals, and the progress of the job's 15-minute step for today.

-- approval time is summed in seconds per person and day and divided by 60 with 3 decimals (v2.3)
ALTER TABLE "kpi_daily_facts" ALTER COLUMN "approval_minutes" TYPE NUMERIC(14,3);

-- last run of the step `today` (tracking and distance of today, tasks whose due_at passed), every 15 minutes
ALTER TABLE "kpi_fact_state" ADD COLUMN "today_at" TIMESTAMPTZ(3);

CREATE INDEX IF NOT EXISTS "tasks_tenant_id_due_at_idx" ON "tasks"("tenant_id", "due_at");
CREATE INDEX IF NOT EXISTS "approval_requests_tenant_id_requester_decided_idx"
  ON "approval_requests"("tenant_id", "requester_user_id", "decided_at");

-- ───────────────────────────── mark triggers (§2.6) ─────────────────────────────
-- attendance register: the person on the day
CREATE FUNCTION kpi_mark_attendance_days() RETURNS trigger LANGUAGE plpgsql AS $$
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
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id, o.date), (n.tenant_id, n.user_id, n.date)) AS x(tenant_id, user_id, d)
     WHERE (o.user_id, o.date, o.check_in_at, o.check_out_at, o.status_code, o.status_codes, o.source, o.note,
            o.late_minutes, o.early_exit_minutes, o.worked_minutes, o.field_work_started_at, o.deleted_at)
           IS DISTINCT FROM
           (n.user_id, n.date, n.check_in_at, n.check_out_at, n.status_code, n.status_codes, n.source, n.note,
            n.late_minutes, n.early_exit_minutes, n.worked_minutes, n.field_work_started_at, n.deleted_at);
  END IF;
  RETURN NULL;
END $$;

-- leave: every day of the request (at most 400 days), old and new range
CREATE FUNCTION kpi_mark_leave_requests() RETURNS trigger LANGUAGE plpgsql AS $$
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
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'leave_requests' FROM (
          SELECT o.id, o.tenant_id, o.user_id, o.from_date, o.to_date FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.user_id, o.from_date, o.to_date, o.from_half, o.to_half, o.status, o.day_list::text) IS DISTINCT FROM (n.user_id, n.from_date, n.to_date, n.from_half, n.to_half, n.status, n.day_list::text)
          UNION ALL
          SELECT n.id, n.tenant_id, n.user_id, n.from_date, n.to_date FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.user_id, o.from_date, o.to_date, o.from_half, o.to_half, o.status, o.day_list::text) IS DISTINCT FROM (n.user_id, n.from_date, n.to_date, n.from_half, n.to_half, n.status, n.day_list::text)) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.from_date, r.to_date - 400), r.to_date, INTERVAL '1 day') d;
  END IF;
  RETURN NULL;
END $$;

-- tasks: the assignee on the organization day of due_at
CREATE FUNCTION kpi_mark_tasks() RETURNS trigger LANGUAGE plpgsql AS $$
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
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.assignee_user_id, (r.due_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'tasks' FROM (
          SELECT o.id, o.tenant_id, o.assignee_user_id, o.due_at FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.assignee_user_id, o.due_at, o.status, o.workflow_version, o.closed_at, o.deleted_at) IS DISTINCT FROM (n.assignee_user_id, n.due_at, n.status, n.workflow_version, n.closed_at, n.deleted_at)
          UNION ALL
          SELECT n.id, n.tenant_id, n.assignee_user_id, n.due_at FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.assignee_user_id, o.due_at, o.status, o.workflow_version, o.closed_at, o.deleted_at) IS DISTINCT FROM (n.assignee_user_id, n.due_at, n.status, n.workflow_version, n.closed_at, n.deleted_at)) r
     WHERE r.assignee_user_id IS NOT NULL AND r.due_at IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

-- approval requests: the requester on the organization day of the decision
CREATE FUNCTION kpi_mark_approval_requests() RETURNS trigger LANGUAGE plpgsql AS $$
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
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.requester_user_id, (r.decided_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = r.tenant_id), 'UTC'))::date, 'approval_requests' FROM (
          SELECT o.id, o.tenant_id, o.requester_user_id, o.decided_at FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.requester_user_id, o.decided_at, o.status::text, o.created_at) IS DISTINCT FROM (n.requester_user_id, n.decided_at, n.status::text, n.created_at)
          UNION ALL
          SELECT n.id, n.tenant_id, n.requester_user_id, n.decided_at FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.requester_user_id, o.decided_at, o.status::text, o.created_at) IS DISTINCT FROM (n.requester_user_id, n.decided_at, n.status::text, n.created_at)) r
     WHERE r.requester_user_id IS NOT NULL AND r.decided_at IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

-- claims: the claimant on every item day of the claim
CREATE FUNCTION kpi_mark_expense_claims() RETURNS trigger LANGUAGE plpgsql AS $$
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
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, i.date, 'expense_claims' FROM (
          SELECT o.id, o.tenant_id, o.user_id FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.user_id, o.status, o.workflow_version, o.decided_at, o.approved_amount, o.deleted_at) IS DISTINCT FROM (n.user_id, n.status, n.workflow_version, n.decided_at, n.approved_amount, n.deleted_at)
          UNION ALL
          SELECT n.id, n.tenant_id, n.user_id FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.user_id, o.status, o.workflow_version, o.decided_at, o.approved_amount, o.deleted_at) IS DISTINCT FROM (n.user_id, n.status, n.workflow_version, n.decided_at, n.approved_amount, n.deleted_at)) r
      JOIN expense_items i ON i.claim_id = r.id;
  END IF;
  RETURN NULL;
END $$;

-- claim items: the claimant on the item's old and new day
CREATE FUNCTION kpi_mark_expense_items() RETURNS trigger LANGUAGE plpgsql AS $$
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
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, c.user_id, r.date, 'expense_items' FROM (
          SELECT o.id, o.tenant_id, o.claim_id, o.date FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.claim_id, o.date, o.amount, o.approved_amount) IS DISTINCT FROM (n.claim_id, n.date, n.amount, n.approved_amount)
          UNION ALL
          SELECT n.id, n.tenant_id, n.claim_id, n.date FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.claim_id, o.date, o.amount, o.approved_amount) IS DISTINCT FROM (n.claim_id, n.date, n.amount, n.approved_amount)) r
      JOIN expense_claims c ON c.id = r.claim_id;
  END IF;
  RETURN NULL;
END $$;

-- daily GPS summaries: only when the distance changed (the job makes summaries itself and must not mark its own work)
CREATE FUNCTION kpi_mark_location_daily_summaries() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, n.date, 'location_daily_summaries' FROM new_rows n
     WHERE NOT EXISTS (SELECT 1 FROM kpi_daily_facts f WHERE f.tenant_id = n.tenant_id AND f.user_id = n.user_id
                          AND f.date = n.date AND f.edition = 'LIVE' AND f.distance_km = round(n.distance_km::numeric, 3));
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, n.date, 'location_daily_summaries'
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     WHERE o.distance_km IS DISTINCT FROM n.distance_km;
  END IF;
  RETURN NULL;
END $$;

-- late positions (v2.3): a batch marks its person for every organization day of its samples before today, and asks
-- for the summary of those days again (the job makes it first, then the fact); today is the 15-minute step's
CREATE FUNCTION kpi_mark_tracking_batch_receipts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH b AS (
    SELECT n.tenant_id, n.user_id,
           (n.first_sample_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = n.tenant_id), 'UTC'))::date AS d0,
           (n.last_sample_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = n.tenant_id), 'UTC'))::date AS d1,
           kpi_today(n.tenant_id) AS today
      FROM new_rows n WHERE n.first_sample_at IS NOT NULL AND n.last_sample_at IS NOT NULL),
  d AS (
    SELECT DISTINCT b.tenant_id, b.user_id, x::date AS date FROM b
     CROSS JOIN LATERAL generate_series(GREATEST(b.d0, b.d1 - 400), LEAST(b.d1, b.today - 1), INTERVAL '1 day') x),
  s AS (
    INSERT INTO location_summary_dirty (tenant_id, user_id, date) SELECT tenant_id, user_id, date FROM d
    ON CONFLICT DO NOTHING)
  INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
  SELECT tenant_id, user_id, date, 'tracking_batches' FROM d;
  RETURN NULL;
END $$;

-- the calendar valid for a person: every day of the old and new validity (at most 400 days back, up to today)
CREATE FUNCTION kpi_mark_employee_calendars() RETURNS trigger LANGUAGE plpgsql AS $$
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
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'employee_calendars' FROM (
          SELECT o.id, o.tenant_id, o.user_id, o.effective_from, o.effective_to FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.user_id, o.calendar_id, o.effective_from, o.effective_to) IS DISTINCT FROM (n.user_id, n.calendar_id, n.effective_from, n.effective_to)
          UNION ALL
          SELECT n.id, n.tenant_id, n.user_id, n.effective_from, n.effective_to FROM old_rows o JOIN new_rows n ON n.id = o.id WHERE (o.user_id, o.calendar_id, o.effective_from, o.effective_to) IS DISTINCT FROM (n.user_id, n.calendar_id, n.effective_from, n.effective_to)) r
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, kpi_today(r.tenant_id)), kpi_today(r.tenant_id)),
                                        INTERVAL '1 day') d;
  END IF;
  RETURN NULL;
END $$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['attendance_days', 'leave_requests', 'tasks', 'approval_requests', 'expense_claims',
                           'expense_items', 'location_daily_summaries', 'employee_calendars'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON %I REFERENCING NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_ins', t, 'kpi_mark_' || t);
    EXECUTE format('CREATE TRIGGER %I AFTER UPDATE ON %I REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_upd', t, 'kpi_mark_' || t);
    EXECUTE format('CREATE TRIGGER %I AFTER DELETE ON %I REFERENCING OLD TABLE AS old_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_del', t, 'kpi_mark_' || t);
  END LOOP;
END $$;
CREATE TRIGGER kpi_mark_tracking_batch_receipts_ins AFTER INSERT ON "tracking_batch_receipts"
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_tracking_batch_receipts();
