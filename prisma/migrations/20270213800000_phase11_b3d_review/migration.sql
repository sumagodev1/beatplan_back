-- Phase 11 B3d, code review (a24b0e4d3719ed4d7).

-- 1. Productive: the part from the outcome and the form is decided once, at the completion, with the master data and
--    the policy of that moment; a linked task that later enters or leaves a DONE state changes only its own part.
--    productive_base = productive without any task; productive_rule = visit.productiveRule at the completion.
--    NULL in both = a visit from before this column: decided once by the backfill or by the first task change
--    (whichever comes first), with the data of that moment, then kept (P11-B76).
ALTER TABLE "visits" ADD COLUMN "productive_base" BOOLEAN;
ALTER TABLE "visits" ADD COLUMN "productive_rule" TEXT;

-- 2. Backfill: person-days that could not be written even alone are set aside (a failed mark, tried again once a day
--    by the marks step) and counted here.
ALTER TABLE "kpi_fact_state" ADD COLUMN "backfill_set_aside" INTEGER NOT NULL DEFAULT 0;

-- 3. A final daily summary (raw_deleted_at set) is never changed by accident: an UPDATE fails with a clear error.
--    Two exceptions, both for one transaction:
--    - app.summary_final = 'keep': the update leaves the row as it was (the night job's upsert, which may meet a row that
--      retention made final after it read it);
--    - app.summary_correction = 'on' by the owner of the table: a deliberate correction by the database owner:
--        BEGIN; SET LOCAL app.summary_correction = 'on';
--        UPDATE location_daily_summaries SET ... WHERE id = ...;   -- raw_deleted_at stays set unless changed here
--        COMMIT;
CREATE OR REPLACE FUNCTION location_summary_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.raw_deleted_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF current_setting('app.summary_correction', true) = 'on'
     AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) THEN
    RETURN NEW;
  END IF;
  IF current_setting('app.summary_final', true) = 'keep' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'location_daily_summaries %: the raw positions of this day are deleted, the summary is final', OLD.id
    USING ERRCODE = 'check_violation',
          HINT = 'A correction by the database owner: SET LOCAL app.summary_correction = ''on'' in the same transaction.';
END $$;
REVOKE ALL ON FUNCTION location_summary_final() FROM PUBLIC;
COMMENT ON FUNCTION location_summary_final() IS
  'A final summary (raw_deleted_at) is not updated: error, except app.summary_final=keep (left as it was, night job) or app.summary_correction=on by the table owner (P11-B74, B3d review).';

-- 4. Security check of 68ad3fa (a27d68e23d423147e, low): without the organization's row kpi_today is NULL; nothing to
--    mark then (the insert would fail on NOT NULL date).
CREATE OR REPLACE FUNCTION kpi_mark_user_days(p_tenant UUID, p_users UUID[], p_reason TEXT) RETURNS VOID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  prev TEXT := current_setting('app.current_tenant_id', true);
  t DATE;
BEGIN
  IF p_tenant IS NULL OR p_users IS NULL OR cardinality(p_users) = 0 THEN
    RETURN;
  END IF;
  t := kpi_today(p_tenant);
  IF t IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.current_tenant_id', p_tenant::text, true);
  INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
  SELECT p_tenant, u, d, p_reason
    FROM (SELECT DISTINCT u FROM unnest(p_users) u WHERE u IS NOT NULL) x
   CROSS JOIN (VALUES (t - 1), (t)) y(d);
  PERFORM set_config('app.current_tenant_id', COALESCE(prev, ''), true);
END $$;
REVOKE ALL ON FUNCTION kpi_mark_user_days(UUID, UUID[], TEXT) FROM PUBLIC, beatplan_app;
