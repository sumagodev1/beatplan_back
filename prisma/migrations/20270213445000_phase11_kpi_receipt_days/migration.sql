-- Phase 11 B3c review round (second comparison + security audit of eafaae1).
--
-- M1 (c): a tracking batch marks only the organization days of the samples it really STORED. Before, the receipt's
-- span covered every received sample (also those dropped as older than the raw retention) and the trigger marked every
-- day between the first and the last one: one 390-day-old sample left 390 marks and asked for 390 summaries again,
-- which then replaced the stored distance by 0 km. The upload now writes the span of the stored samples (none stored:
-- no span, nothing marked), and the trigger takes the days of this batch's own samples (recorded_on is the
-- organization day; batch_id is the phone's text, compared in lower case), so no day between is marked either.
CREATE OR REPLACE FUNCTION kpi_mark_tracking_batch_receipts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH b AS (
    SELECT n.tenant_id, n.user_id, n.batch_id, n.first_sample_at, n.last_sample_at, kpi_today(n.tenant_id) AS today
      FROM new_rows n WHERE n.first_sample_at IS NOT NULL AND n.last_sample_at IS NOT NULL AND n.stored > 0),
  d AS (
    SELECT DISTINCT b.tenant_id, b.user_id, s.recorded_on AS date FROM b
      JOIN location_samples s ON s.tenant_id = b.tenant_id AND s.user_id = b.user_id AND lower(s.batch_id) = b.batch_id::text
       AND s.recorded_at BETWEEN b.first_sample_at AND b.last_sample_at
     WHERE s.recorded_on < b.today AND s.recorded_on >= b.today - 400),
  s AS (
    INSERT INTO location_summary_dirty (tenant_id, user_id, date) SELECT tenant_id, user_id, date FROM d
    ON CONFLICT DO NOTHING)
  INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
  SELECT tenant_id, user_id, date, 'tracking_batches' FROM d;
  RETURN NULL;
END $$;
