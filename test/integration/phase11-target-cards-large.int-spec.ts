import { addDays, addMonths } from '../../src/common/dates.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { addFixViewer, FIX_MANAGER_KEYS, type KpiFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  type WebSession,
  webLogin,
} from '../support/harness.js';

const [PEOPLE, TEAMS, MONTHS, DAYS] = [1_500, 50, 12, 4];
const TABLES = [
  'hierarchy_closure',
  'hierarchy_nodes',
  'kpi_daily_facts',
  'kpi_snapshots',
  'node_user_assignments',
  'target_allocations',
  'targets',
  'users',
];

/**
 * P11-B224: the cards of targets of a large area. The sum went through the people one by one and month by month: with
 * 5 000 people the trend of a year took 7 s, without statistics it never ended. Now each table is read a few times,
 * whatever the number of people and months. Rows, not time: see phase11-reports-new-organization.
 */
describeDb('Phase 11 — the targets of a large area added up', () => {
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTestTenant>>;
  let head: WebSession;
  let area: string;
  const card: Record<string, string> = {};

  const autovacuum = async (how: string) => {
    for (const x of TABLES.filter((x) => x !== 'kpi_daily_facts'))
      await h.owner.$executeRawUnsafe(`ALTER TABLE ${x} ${how}`);
  };

  beforeAll(async () => {
    h = await createHarness();
    await autovacuum('SET (autovacuum_enabled = off)');
    await h.owner.$executeRaw`ANALYZE`;
    t = await seedTestTenant(h, 'TCL');
    const { tenantId, today } = t;
    const id = Prisma.sql`${tenantId}::uuid`;
    const first = `${addMonths(today, 1 - MONTHS).slice(0, 7)}-01`;
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'target', isPublished: true },
    });
    const roots = await h.owner.hierarchyNode.findMany({ where: { tenantId, parentId: null } });
    const root = (tree: string) => roots.find((x) => x.treeKey === tree)!;
    area = root('TERRITORY').id;
    await h.owner.$transaction(
      async (tx) => {
        // a place since a year would mark each day of each person for the figures
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`
          INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
          SELECT gen_random_uuid(), ${id}, 'P-' || g, 'Person ' || g, '6' || lpad(g::text, 9, '0'), now()
            FROM generate_series(1, ${PEOPLE}::int) g`;
        for (const tree of ['ORG_REPORTING', 'TERRITORY'])
          await tx.$executeRaw`
            WITH made AS (
              INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
              SELECT gen_random_uuid(), ${id}, ${tree}, ${root(tree).levelId}::uuid, ${root(tree).id}::uuid, 'T-' || g, 'Team ' || g, now()
                FROM generate_series(1, ${TEAMS}::int) g RETURNING id, code)
            INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
            SELECT gen_random_uuid(), ${id}, ${tree}, m.id, u.id, TRUE, ${first}::date
              FROM users u JOIN made m ON m.code = 'T-' || (1 + substr(u.employee_code, 3)::int % ${TEAMS}::int)
             WHERE u.tenant_id = ${id} AND u.employee_code LIKE 'P-%'`;
        await tx.$executeRaw`
          INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date)
          SELECT gen_random_uuid(), ${id}, 'MONTH', d::date, (d + interval '1 month' - interval '1 day')::date
            FROM generate_series(${first}::date, ${today}::date, interval '1 month') d ON CONFLICT DO NOTHING`;
        await tx.$executeRaw`
          WITH made AS (
            INSERT INTO targets (id, tenant_id, period_id, node_id, type_code, value, status, workflow_version)
            SELECT gen_random_uuid(), ${id}, p.id, n.id, 'VISIT', 1000, 'PUBLISHED', ${wf.version}
              FROM planning_periods p JOIN hierarchy_nodes n ON n.tenant_id = ${id} AND n.tree_key = 'ORG_REPORTING' AND n.code LIKE 'T-%'
             WHERE p.tenant_id = ${id} AND p.kind = 'MONTH'
            RETURNING id, node_id)
          INSERT INTO target_allocations (id, tenant_id, target_id, user_id, value)
          SELECT gen_random_uuid(), ${id}, m.id, a.user_id, 10
            FROM made m JOIN node_user_assignments a ON a.node_id = m.node_id`;
        await tx.$executeRaw`SELECT ensure_kpi_fact_partitions(${first}::date, ${MONTHS}::int)`;
        await tx.$executeRaw`
          INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, completed_visits, planned_visits)
          SELECT ${id}, u.id, d::date + g, 'LIVE', 2, 3
            FROM users u CROSS JOIN generate_series(${first}::date, ${today}::date, interval '1 month') d
           CROSS JOIN generate_series(0, ${DAYS - 1}::int) g
           WHERE u.tenant_id = ${id} AND u.employee_code LIKE 'P-%'`;
      },
      { timeout: 120_000 },
    );
    const prisma = h.app.get(PrismaService);
    for (const tree of ['ORG_REPORTING', 'TERRITORY'])
      await prisma.withTenant(tenantId, (tx) => closureRebuildTree(tx, tenantId, tree));
    await addFixViewer(h, { tenantId, T: t } as unknown as KpiFix, {
      ...{ name: 'Head', mobile: '9000007970', places: [] },
      grants: [{ scope: 'ORG', keys: [...FIX_MANAGER_KEYS, 'dashboard.org.view'] }],
    });
    const board = await h.owner.dashboardTemplate.findFirstOrThrow({ where: { tenantId, key: 'BUSINESS_HEAD' } });
    for (const [widgetKey, config] of [
      ['target_trend', { type: 'VISIT', months: MONTHS }],
      ['target_achievement', { types: ['VISIT'], periodKind: 'MONTH' }],
    ] as const) {
      const w = await h.owner.dashboardWidget.create({
        data: { tenantId, templateId: board.id, widgetKey, sortOrder: 900, config },
      });
      card[widgetKey] = w.id;
    }
    head = await webLogin(h, t.code, '9000007970', DEMO_PASSWORD);
    // work that the job has not added up yet is calculated by the answer itself: not what is measured here
    for (const x of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await h.owner.$executeRawUnsafe(`DELETE FROM ${x} WHERE tenant_id = '${tenantId}'`);
  }, 300_000);
  afterAll(async () => {
    await autovacuum('RESET (autovacuum_enabled)');
    await h.owner.$executeRaw`ANALYZE`;
    await h.close();
  });

  /** Rows read so far of each table; a partition counts for its table. */
  const readSoFar = async (): Promise<Map<string, number>> => {
    // a connection hands in its counts late: ask every connection for them now
    const prisma = h.app.get(PrismaService);
    // those of the preparation too: its rows read once for each person would be counted for the first question
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        await prisma.withTenant(t.tenantId, (tx) => tx.$executeRaw`SELECT pg_stat_force_next_flush(), pg_sleep(0.1)`);
        await h.owner.$executeRaw`SELECT pg_stat_force_next_flush(), pg_sleep(0.1)`;
      }),
    );
    const rows = await h.owner.$queryRaw<{ t: string; n: number }[]>`
      SELECT x.t, sum(x.n)::float8 AS n FROM (
        SELECT CASE WHEN s.relname LIKE 'kpi_daily_facts%' THEN 'kpi_daily_facts' ELSE s.relname END AS t,
               s.seq_tup_read + COALESCE((SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = s.relid), 0) AS n
          FROM pg_stat_user_tables s) x WHERE x.t = ANY(${TABLES}::text[]) GROUP BY 1`;
    return new Map(rows.map((x) => [x.t, x.n]));
  };

  it.each([
    ['not known yet', 'target_trend'],
    ['not known yet', 'target_achievement'],
    ['known', 'target_trend'],
    ['known', 'target_achievement'],
  ] as const)('%s to the statistics, %s: each table a few times, never again for each person', async (state, key) => {
    if (state === 'known') await h.owner.$executeRaw`ANALYZE`;
    const held = new Map(
      await Promise.all(
        TABLES.map(async (x) => {
          const [r] = await h.owner.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::float8 AS n FROM ${x}`);
          return [x, r!.n] as const;
        }),
      ),
    );
    const before = await readSoFar();
    const r = await h
      .http()
      .post(`/api/v1/dashboards/widgets/${card[key]}/data`)
      .set(head.headers)
      .send({ period: { from: t.today, to: addDays(t.today, 1) }, territoryNodeId: area });
    const read = [...(await readSoFar())].map(([x, n]) => [x, n - (before.get(x) ?? 0)] as const);
    process.stdout.write(
      `[reads] ${key} ${state}: ${r.status}, ${read.map(([x, n]) => `${x} ${n}/${held.get(x)}`).join(', ')}\n`,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data.data as { points?: object[]; items?: object[]; count?: number };
    const all = { target: PEOPLE * 10, actual: PEOPLE * DAYS * 2, achievementPct: 80 };
    if (d.points) expect(d.points.slice(0, -1)).toMatchObject(Array.from({ length: MONTHS - 1 }, () => all));
    else expect([d.count, d.items!.length]).toEqual([PEOPLE, 1]);
    for (const [x, n] of read) expect(n, x).toBeLessThanOrEqual(Math.max(5 * held.get(x)!, 1_000));
  });
});
