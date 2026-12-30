-- Phase 11 B3d (review of the retention rule, third case): a daily summary whose raw positions retention has deleted
-- is never written again. Retention sets raw_deleted_at in the same transaction as the deletion; from then on neither
-- the summary nor the GPS parts of its facts change. Rows from before this column keep the counting rule
-- (summarizeIn, tracking-facts): positions received up to computed_at.
ALTER TABLE "location_daily_summaries" ADD COLUMN "raw_deleted_at" TIMESTAMPTZ(3);

COMMENT ON COLUMN "location_daily_summaries"."raw_deleted_at" IS
  'Set by retention in the transaction that deleted raw positions of this day: the row is final (never NULL again, never rewritten).';

-- every writer, not only the code: once set, an UPDATE leaves the row as it was (an upsert of the night job is a no-op)
CREATE FUNCTION location_summary_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.raw_deleted_at IS NOT NULL THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION location_summary_final() FROM PUBLIC;

CREATE TRIGGER location_summary_final BEFORE UPDATE ON "location_daily_summaries"
  FOR EACH ROW EXECUTE FUNCTION location_summary_final();
