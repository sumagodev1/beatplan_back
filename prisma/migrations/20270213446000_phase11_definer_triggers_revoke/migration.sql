-- Phase 11 B3c review round (second comparison + security audit of eafaae1).
--
-- S1: a SECURITY DEFINER trigger function must not be callable by anybody: with EXECUTE, the API role could attach it to
-- a temporary table of its own and feed it rows of another organization (role_assignment_history_track() ended a row
-- of another organization's role history; kpi_mark_holidays_ins() marked another organization). Triggers fire without
-- the EXECUTE right of the session, so the real triggers keep working. Every such function, also the older ones; a
-- catalogue test fails for a new one without this.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND p.prorettype = 'trigger'::regtype LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, beatplan_app', f);
  END LOOP;
END $$;
