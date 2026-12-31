-- Phase 11 (P11-K84): PostgreSQL counts again after an import, also in a large installation.
-- As delivered it collects the statistics of a table after changes to a tenth of its rows. A new organization with
-- 50 000 customers in a table of 1 000 000 is below that: the planner expects 1 700 rows and picks plans for them.
-- Half a percent instead: 50 000 rows are noticed in tables of up to 10 million. A share and not a fixed number, because
-- a fixed 5 000 would leave a small installation (3 000 customers) without any statistics for good.
-- Only the tables an import fills. Visits, plan items, positions and the person-days of the KPIs change all day and stay
-- as they are. Only the settings change (SHARE UPDATE EXCLUSIVE: reads and writes go on); may run again.
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'customers', 'customer_assignments', 'customer_history',
    'users', 'employee_profiles', 'user_roles', 'node_user_assignments',
    'beats', 'beat_customers', 'beat_assignments',
    'hierarchy_nodes', 'hierarchy_node_history', 'hierarchy_closure', 'hierarchy_closure_history'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I SET (autovacuum_analyze_scale_factor = 0.005)', t);
  END LOOP;
END
$$;
