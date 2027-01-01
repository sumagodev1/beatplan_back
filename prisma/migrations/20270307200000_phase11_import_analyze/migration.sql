-- Phase 11 (P11-B219): statistics at the end of a large import, not only when PostgreSQL looks by itself.
-- It looks once a minute (20270301200000), and an all-or-nothing import is not seen before its end: until then it expects
-- one row of a new organization of 20 000 people, and the lists of a manager of all of them took over 20 s.
-- The API role is not the owner of the tables and may not ANALYZE: SECURITY DEFINER, no parameters, only the tables that
-- an import fills, and only those of which more changed than PostgreSQL itself waits for, at least 1 000 rows.
-- ANALYZE doesn't stop reads or writes. It keeps its lock against a second ANALYZE, VACUUM and changes of the table until
-- its transaction ends: call it in a statement of its own. SKIP_LOCKED: a table that somebody else has is not waited for.
CREATE OR REPLACE FUNCTION import_analyze() RETURNS TEXT[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
  v_done TEXT[] := '{}';
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS t, c.relname
      FROM pg_class c JOIN pg_stat_user_tables s ON s.relid = c.oid
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
       AND c.relname = ANY (ARRAY[
         'customers', 'customer_assignments', 'customer_history',
         'users', 'employee_profiles', 'user_roles', 'node_user_assignments',
         'beats', 'beat_customers', 'beat_assignments',
         'hierarchy_nodes', 'hierarchy_node_history', 'hierarchy_closure', 'hierarchy_closure_history'])
       AND s.n_mod_since_analyze > GREATEST(1000, c.reltuples * 0.005)
     ORDER BY c.relname
  LOOP
    EXECUTE format('ANALYZE (SKIP_LOCKED) %s', r.t);
    v_done := v_done || r.relname::text;
  END LOOP;
  RETURN v_done;
END
$$;
REVOKE ALL ON FUNCTION import_analyze() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION import_analyze() TO beatplan_app;
