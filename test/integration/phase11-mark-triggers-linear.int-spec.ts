import { createHarness, describeDb, type Harness } from '../support/harness.js';

type Fn = { name: string; src: string; table: string };
type PlanNode = { 'Join Type'?: string; Plans?: PlanNode[] };

/**
 * P11-B113: a trigger that compares the rows before and after a change must not compare every row with every row. The
 * plan is kept for the connection, so a plan made for one row serves ten thousand later. Only a FULL JOIN that the
 * planner keeps as such can never be a nested loop; a condition on one side alone quietly makes it an ordinary join.
 */
describeDb('Phase 11 — triggers that compare rows before and after a change', () => {
  let h: Harness;
  let fns: Fn[] = [];

  beforeAll(async () => {
    h = await createHarness();
    fns = await h.owner.$queryRaw<Fn[]>`
      SELECT DISTINCT ON (p.proname) p.proname::text AS name, p.prosrc AS src, t.tgrelid::regclass::text AS "table"
        FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal AND t.tgoldtable IS NOT NULL AND t.tgnewtable IS NOT NULL
       ORDER BY p.proname, t.tgrelid`;
  });
  afterAll(async () => h?.close());

  /** The statements of a function that join both lists, without the PL/pgSQL around them. */
  const statements = (src: string): string[] =>
    src
      .replace(/--[^\n]*/g, '')
      .replace(/\bPERFORM\b/g, 'SELECT')
      // THEN and ELSE of a CASE stand inside a statement, those of an IF at the end of a line
      .split(/;|\bLOOP\b|\bTHEN[ \t]*\n|\bELSE[ \t]*\n/)
      .filter((x) => /old_rows/.test(x) && /new_rows/.test(x))
      .map((x) => {
        const from = x.search(/\bWITH\b|\bINSERT\b|\bSELECT\b/);
        return x.slice(from).replace(/\bINTO ids\b/, '');
      });
  const fullJoins = (n: PlanNode): number =>
    (n['Join Type'] === 'Full' ? 1 : 0) + (n.Plans ?? []).reduce((a, p) => a + fullJoins(p), 0);

  const planOf = (table: string, sql: string) =>
    h.owner.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE old_rows (LIKE ${table}) ON COMMIT DROP`);
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE new_rows (LIKE ${table}) ON COMMIT DROP`);
      await tx.$executeRawUnsafe('SET LOCAL enable_hashjoin = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_mergejoin = off');
      const r = await tx.$queryRawUnsafe<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>(`EXPLAIN (FORMAT JSON) ${sql}`);
      return fullJoins(r[0]!['QUERY PLAN'][0]!.Plan);
    });

  it('recognises an ordinary join and a full join that a condition undoes', async () => {
    const diff = 'o.status IS DISTINCT FROM n.status';
    const from = (join: string) => `SELECT n.id FROM old_rows o ${join} JOIN new_rows n ON n.id = o.id WHERE ${diff}`;
    expect(await planOf('users', from(''))).toBe(0);
    expect(await planOf('users', `${from('FULL')} AND n.tenant_id IS NOT NULL`)).toBe(0);
    expect(await planOf('users', from('FULL'))).toBe(1);
  });

  it('keeps every comparison a full join, even where the planner would like a nested loop', async () => {
    const wrong: string[] = [];
    let checked = 0;
    for (const f of fns)
      for (const sql of statements(f.src)) {
        const wanted = (sql.match(/JOIN\s+new_rows/g) ?? []).length;
        if (!wanted) {
          // compared in another way (a comma, EXISTS, old_rows joined to new_rows): nothing here keeps it from a nested loop
          wrong.push(`${f.name}: compares without FULL JOIN new_rows`);
          continue;
        }
        checked += wanted;
        const found = await planOf(f.table, sql);
        if (found !== wanted) wrong.push(`${f.name}: ${found} of ${wanted}`);
      }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThanOrEqual(30);
  });
});
