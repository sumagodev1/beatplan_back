import { addDays } from '../../src/common/dates.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { addFixViewer, type KpiFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  type WebSession,
  webLogin,
} from '../support/harness.js';

const [PEOPLE, REGIONS, TEAMS] = [3_000, 10, 150];
const MANAGER = ['portal.org.access', 'report.standard.view', 'visit.record.view', 'target.record.view'];
const TABLES = [
  'node_user_assignments',
  'hierarchy_closure',
  'hierarchy_nodes',
  'target_allocations',
  'targets',
  'users',
];

/**
 * A large organization that came after the statistics were made (P11-B219): PostgreSQL expects one row of it in every
 * table, and joins thousands of people with hundreds of nodes row by row. RPT-23 of 20 000 people on 500 nodes ran out of
 * time, also for a manager of 51, and for the manager of all also with statistics. Rows, not time: see
 * phase11-reports-few-people.
 */
describeDb('Phase 11 — targets of a large organization that the statistics do not know yet', () => {
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTestTenant>>;
  const who = {} as Record<'all' | 'team', WebSession>;
  let week: { from: string; to: string };

  const autovacuum = async (how: string) => {
    for (const x of TABLES) await h.owner.$executeRawUnsafe(`ALTER TABLE ${x} ${how}`);
  };

  beforeAll(async () => {
    h = await createHarness();
    await autovacuum('SET (autovacuum_enabled = off)');
    await h.owner.$executeRaw`ANALYZE`;
    t = await seedTestTenant(h, 'NEWORG');
    const { tenantId, today } = t;
    const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    week = { from: addDays(monday, -7), to: addDays(monday, -1) };
    const id = Prisma.sql`${tenantId}::uuid`;
    const root = t.nodeIds.ORG_REPORTING!.root!;
    const { levelId } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: root } });
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'target', isPublished: true },
    });
    const type = await h.owner.masterValue.findFirstOrThrow({ where: { tenantId, list: { key: 'target_type' } } });
    await h.owner.$transaction(
      async (tx) => {
        // a place since 400 days would mark 400 days of each person for the figures
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`
          INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
          SELECT gen_random_uuid(), ${id}, 'P-' || g, 'Person ' || lpad(g::text, 5, '0'), '6' || lpad(g::text, 9, '0'), now()
            FROM generate_series(1, ${PEOPLE}::int) g`;
        await tx.$executeRaw`
          INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
          SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', ${levelId}::uuid, ${root}::uuid, 'R-' || g, 'Region ' || lpad(g::text, 2, '0'), now()
            FROM generate_series(1, ${REGIONS}::int) g`;
        await tx.$executeRaw`
          INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
          SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', ${levelId}::uuid, n.id, 'T-' || g, 'Team ' || lpad(g::text, 3, '0'), now()
            FROM generate_series(1, ${TEAMS}::int) g
            JOIN hierarchy_nodes n ON n.tenant_id = ${id} AND n.code = 'R-' || (1 + g % ${REGIONS}::int)`;
        await tx.$executeRaw`
          INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
          SELECT gen_random_uuid(), ${id}, 'ORG_REPORTING', n.id, u.id, TRUE, ${today}::date - 400
            FROM users u JOIN hierarchy_nodes n ON n.tenant_id = ${id} AND n.code = 'T-' || (1 + substr(u.employee_code, 3)::int % ${TEAMS}::int)
           WHERE u.tenant_id = ${id} AND u.employee_code LIKE 'P-%'`;
        await tx.$executeRaw`
          INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date)
          VALUES (gen_random_uuid(), ${id}, 'WEEK', ${week.from}::date, ${week.to}::date) ON CONFLICT DO NOTHING`;
        await tx.$executeRaw`
          WITH made AS (
            INSERT INTO targets (id, tenant_id, period_id, node_id, type_code, value, status, workflow_version)
            SELECT gen_random_uuid(), ${id}, p.id, n.id, ${type.code}, 1000, 'PUBLISHED', ${wf.version}
              FROM planning_periods p JOIN hierarchy_nodes n ON n.tenant_id = ${id} AND n.code LIKE 'T-%'
             WHERE p.tenant_id = ${id} AND p.kind = 'WEEK' AND p.start_date = ${week.from}::date
            RETURNING id, node_id)
          INSERT INTO target_allocations (id, tenant_id, target_id, user_id, value)
          SELECT gen_random_uuid(), ${id}, m.id, a.user_id, 10
            FROM made m JOIN node_user_assignments a ON a.node_id = m.node_id`;
      },
      { timeout: 120_000 },
    );
    const prisma = h.app.get(PrismaService);
    await prisma.withTenant(tenantId, (tx) => closureRebuildTree(tx, tenantId, 'ORG_REPORTING'));
    const team = await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId, code: 'T-5' } });
    for (const [i, [k, nodeId]] of (
      [
        ['all', root],
        ['team', team.id],
      ] as const
    ).entries()) {
      const mobile = `900000785${i}`;
      await addFixViewer(h, { tenantId, T: t } as unknown as KpiFix, {
        ...{ name: `Manager ${k}`, mobile, grants: [{ scope: 'REPORTING_SUBTREE', keys: MANAGER }] },
        places: [['ORG_REPORTING', nodeId]],
      });
      who[k] = await webLogin(h, t.code, mobile, DEMO_PASSWORD);
    }
    // work that the job has not added up yet is calculated by the answer itself: not what is measured here
    for (const x of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await h.owner.$executeRawUnsafe(`DELETE FROM ${x} WHERE tenant_id = '${tenantId}'`);
  }, 300_000);
  afterAll(async () => {
    await autovacuum('RESET (autovacuum_enabled)');
    await h.owner.$executeRaw`ANALYZE`;
    await h.close();
  });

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
      SELECT t.relname AS t, (t.seq_tup_read
               + COALESCE((SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = t.relid), 0))::float8 AS n
        FROM pg_stat_user_tables t WHERE t.relname = ANY(${TABLES}::text[])`;
    return new Map(rows.map((x) => [x.t, x.n]));
  };

  it.each([
    ['not known yet', 'team'],
    ['not known yet', 'all'],
    ['known', 'team'],
    ['known', 'all'],
  ] as const)('%s, manager of %s: each table a few times, never again for each person', async (state, k) => {
    if (state === 'known') await h.owner.$executeRaw`ANALYZE`;
    const [held] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT ((SELECT count(*) FROM node_user_assignments) + (SELECT count(*) FROM hierarchy_closure) + (SELECT count(*) FROM hierarchy_nodes)
              + (SELECT count(*) FROM target_allocations) + (SELECT count(*) FROM targets) + (SELECT count(*) FROM users))::float8 AS n`;
    const before = await readSoFar();
    const r = await h
      .http()
      .post('/api/v1/reports/RPT-23/run')
      .set(who[k].headers)
      .send({ filters: { period: week }, pageSize: 50 });
    const by = [...(await readSoFar())].map(([x, n]) => [x, n - before.get(x)!] as const).sort((a, b) => b[1] - a[1]);
    const read = by.reduce((n, [, x]) => n + x, 0);
    process.stdout.write(
      `[reads] RPT-23 ${state}, ${k}: ${r.status}, ${read} read of ${held!.n} (${by.map((x) => x.join(' ')).join(', ')})\n`,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { rows, pagination } = r.body.data as {
      rows: { cells: { subject: { name: string } } }[];
      pagination: { total: number };
    };
    const [teams, each] = [k === 'all' ? TEAMS : 1, PEOPLE / TEAMS];
    expect(pagination.total).toBe(teams + PEOPLE * (teams / TEAMS));
    // the first team in the order of the tree, then its people by name
    const first = k === 'all' ? 10 : 5;
    const people = Array.from({ length: each }, (_, i) => `Person ${String(first - 1 + i * TEAMS).padStart(5, '0')}`);
    expect(rows.slice(0, 1 + each).map((x) => x.cells.subject.name)).toEqual([
      `Team ${String(first).padStart(3, '0')}`,
      ...people,
    ]);
    expect(read).toBeLessThan(8 * held!.n);
  });
});
