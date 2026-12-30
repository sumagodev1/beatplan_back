import { createHarness, describeDb, type Harness } from '../support/harness.js';

/** P11-K84: PostgreSQL collects statistics after an import of one organization, also in a large table. */
describeDb('Phase 11 — statistics after an import', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  /** Changed rows of a table with `rows` rows after which PostgreSQL analyzes it */
  const after = async (table: string, rows: number): Promise<number> => {
    const [r] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT (COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                         WHERE option_name = 'autovacuum_analyze_threshold'),
                       current_setting('autovacuum_analyze_threshold'))::float8
              + ${rows}::float8 * COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                                             WHERE option_name = 'autovacuum_analyze_scale_factor'),
                                           current_setting('autovacuum_analyze_scale_factor'))::float8)::float8 AS n
        FROM pg_class c WHERE c.oid = ${`public.${table}`}::regclass`;
    return r!.n;
  };

  it.each([
    'customers',
    'customer_assignments',
    'customer_history',
    'users',
    'employee_profiles',
    'user_roles',
    'node_user_assignments',
    'beats',
    'beat_customers',
    'beat_assignments',
    'hierarchy_nodes',
    'hierarchy_node_history',
    'hierarchy_closure',
    'hierarchy_closure_history',
  ])('%s: a new organization is noticed in a large table, and a small table is not forgotten', async (table) => {
    expect(await after(table, 1_000_000)).toBeLessThan(6_000);
    expect(await after(table, 0)).toBeLessThan(100);
  });

  it.each(['visits', 'plan_items'])('%s changes all day: not counted again every minute', async (table) => {
    expect(await after(table, 1_000_000)).toBeGreaterThan(50_000);
  });
});
