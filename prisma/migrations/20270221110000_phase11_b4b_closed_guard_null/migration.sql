-- Phase 11 B4b (P11-B99): the guard of the CLOSED facts with a session that never set app.kpi_retention.
-- current_setting('app.kpi_retention', true) is NULL there, so for the table owner NOT (DELETE AND NULL AND owner) was
-- NULL and IF NULL let the DELETE through: the owner could delete CLOSED facts without the purge functions. The API
-- role was refused (NULL AND false). An unset setting is now '' (off). Same function otherwise; the comment of the
-- function stays (CREATE OR REPLACE keeps it); the fixed search_path of B3d is given again (OR REPLACE resets it).
CREATE OR REPLACE FUNCTION kpi_facts_closed_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD."edition" = 'CLOSED'
     AND NOT (TG_OP = 'DELETE' AND COALESCE(current_setting('app.kpi_retention', true), '') = 'on'
              AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)) THEN
    RAISE EXCEPTION 'closed facts are never changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
