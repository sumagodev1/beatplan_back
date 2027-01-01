import { addDays } from '../../src/common/dates.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { closureRebuildTree } from '../../src/hierarchy/hierarchy-sql.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  type WebSession,
  webLogin,
} from '../support/harness.js';

/** More people than a run names one by one (`FEW` of the reader), and an organization far below that */
const [LARGE, SMALL, AREA] = [2_100, 60, 50];
const WORK = ['plans', 'visits', 'plan_items', 'exception_events', 'carry_forward_records', 'visit_events'];
const BASE = ['users', 'customers', 'beats', 'node_user_assignments', 'customer_assignments'];
const TABLES = [...WORK, ...BASE];
const REPORTS = ['RPT-08', 'RPT-09', 'RPT-10', 'RPT-11', 'RPT-12', 'RPT-13', 'RPT-22'];
/** The coverage of all customers is made first; carried work has no index for a person or a customer */
const WHOLE = ['RPT-10', 'RPT-22'];
/** Filters that a report does not have */
const WITHOUT: Record<string, string> = {
  'RPT-08': 'one customer',
  'RPT-10': 'one beat',
  'RPT-22': 'one beat',
  'RPT-12': 'one beat',
  'RPT-13': 'one beat',
};
type Org = Awaited<ReturnType<typeof seedTestTenant>>;

/**
 * How many rows of the big tables a report reads (reviews of d126fc5 and 728fdd0): about few people, one customer or one
 * beat not what the others have, and for everybody not again for each row. Rows, not time, so that it does not depend on
 * what else the computer does. Without statistics (right after an import) a statement may go through an organization
 * once.
 */
describeDb('Phase 11 — how much a report reads', () => {
  let h: Harness;
  const orgs = {} as Record<'large' | 'small', { t: Org; admin: WebSession }>;
  let one: string;
  let area: string;
  let beat: string;

  /**
   * A visit every fifth day of the last 60, a planned item for four of five, and of these every fourth missed, with an
   * exception and a record that carries it forward.
   */
  const fill = async (t: Org, people: number) => {
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: t.tenantId, key: 'plan', isPublished: true },
    });
    const live = (wf.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === 'IN_PROGRESS',
    )!.code;
    const id = Prisma.sql`${t.tenantId}::uuid`;
    const run = (sql: Prisma.Sql) => h.owner.$executeRaw(sql);
    await run(Prisma.sql`
      INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
      SELECT gen_random_uuid(), ${id}, 'FEW-' || g, 'Person ' || g, '6' || lpad(g::text, 9, '0'), now()
        FROM generate_series(1, ${people}::int) g`);
    await run(Prisma.sql`
      WITH c AS (
        INSERT INTO customers (id, tenant_id, code, name, visit_every_days, assigned_user_id, created_at, updated_at)
        SELECT gen_random_uuid(), ${id}, 'FEW-' || g, 'Customer ' || g, 14, u.id, now() - interval '400 days', now()
          FROM generate_series(1, 500) g JOIN users u ON u.tenant_id = ${id} AND u.employee_code = 'FEW-' || (1 + g % ${people}::int)
        RETURNING id, assigned_user_id, created_at)
      INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, valid_from)
      SELECT gen_random_uuid(), ${id}, id, assigned_user_id, created_at FROM c`);
    await run(Prisma.sql`
      INSERT INTO beats (id, tenant_id, code, name, updated_at)
      SELECT gen_random_uuid(), ${id}, 'FEW-' || g, 'Beat ' || g, now() FROM generate_series(1, 2000) g`);
    await run(Prisma.sql`
      INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date)
      SELECT gen_random_uuid(), ${id}, 'WEEK', d, d + interval '6 days'
        FROM generate_series(date_trunc('week', ${t.today}::date - 63), ${t.today}::date, interval '7 days') d
      ON CONFLICT DO NOTHING`);
    await run(Prisma.sql`
      INSERT INTO plans (id, tenant_id, period_id, kind, owner_user_id, status, workflow_version)
      SELECT gen_random_uuid(), ${id}, pp.id, 'WEEK', u.id, ${live}, ${wf.version}
        FROM users u JOIN planning_periods pp ON pp.tenant_id = u.tenant_id AND pp.kind = 'WEEK'
       WHERE u.tenant_id = ${id} AND u.employee_code LIKE 'FEW-%'`);
    await run(Prisma.sql`
      WITH made AS (
        SELECT gen_random_uuid() AS vid, gen_random_uuid() AS iid, u.id AS user_id, ${t.today}::date - 5 * d - 1 - n % 5 AS date,
               n * 12 + d AS g, d
          FROM (SELECT x.id, substr(x.employee_code, 5)::int AS n FROM users x
                 WHERE x.tenant_id = ${id} AND x.employee_code LIKE 'FEW-%') u CROSS JOIN generate_series(0, 11) d),
      c AS (SELECT id, substr(code, 5)::int AS n FROM customers WHERE tenant_id = ${id} AND code LIKE 'FEW-%'),
      b AS (SELECT id, substr(code, 5)::int AS n FROM beats WHERE tenant_id = ${id} AND code LIKE 'FEW-%'),
      v AS (
        INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, status, completed_at)
        SELECT m.vid, ${id}, c.id, m.user_id, m.date, 'COMPLETED', now() FROM made m JOIN c ON c.n = 1 + m.g % 500
         WHERE m.g % 5 = 0 OR m.g % 4 <> 0),
      i AS (
        INSERT INTO plan_items (id, tenant_id, plan_id, user_id, date, item_type, customer_id, beat_id, sequence, state, visit_id)
        SELECT m.iid, ${id}, pl.id, m.user_id, m.date, 'VISIT', c.id, b.id, 1,
               CASE WHEN m.g % 4 = 0 THEN 'MISSED' ELSE 'EXECUTED' END, CASE WHEN m.g % 4 <> 0 THEN m.vid END
          FROM made m JOIN c ON c.n = 1 + m.g % 500 JOIN b ON b.n = 1 + m.g % 2000
          JOIN planning_periods pp ON pp.tenant_id = ${id} AND pp.kind = 'WEEK' AND m.date BETWEEN pp.start_date AND pp.end_date
          JOIN plans pl ON pl.period_id = pp.id AND pl.owner_user_id = m.user_id
         WHERE m.g % 5 <> 0
        RETURNING *),
      e AS (
        INSERT INTO exception_events (id, tenant_id, kind, user_id, customer_id, plan_item_id, date, reason_code, status, source)
        SELECT gen_random_uuid(), ${id}, 'MISSED', user_id, customer_id, id, date, 'OTHER', 'OPEN', 'JOB' FROM i WHERE state = 'MISSED')
      INSERT INTO carry_forward_records (id, tenant_id, origin_item_id, from_item_id, decision, customer_id, original_user_id,
                                         original_date, new_user_id, new_date, chain_count, created_at)
      SELECT gen_random_uuid(), ${id}, id, id, 'CARRY_FORWARD', customer_id, user_id, date, user_id, date + 1, 1,
             date + interval '12 hours'
        FROM i WHERE state = 'MISSED'`);
  };

  beforeAll(async () => {
    h = await createHarness();
    for (const [name, people] of [
      ['large', LARGE],
      ['small', SMALL],
    ] as const) {
      const t = await seedTestTenant(h, name === 'large' ? 'FEWL' : 'FEWS');
      await fill(t, people);
      orgs[name] = { t, admin: await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD) };
    }
    const { t } = orgs.large;
    const { tenantId } = t;
    one = (await h.owner.user.findFirstOrThrow({ where: { tenantId, employeeCode: 'FEW-7' } })).id;
    beat = (await h.owner.beat.findFirstOrThrow({ where: { tenantId, code: 'FEW-7' } })).id;
    // an area of 50 people, there since before the period
    const root = t.nodeIds.ORG_REPORTING!.root!;
    const above = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: root } });
    const node = await h.owner.hierarchyNode.create({
      data: { tenantId, treeKey: 'ORG_REPORTING', levelId: above.levelId, parentId: root, code: 'FEW', name: 'Area' },
    });
    area = node.id;
    await h.app.get(PrismaService).withTenant(tenantId, (tx) => closureRebuildTree(tx, tenantId, 'ORG_REPORTING'));
    const own = Prisma.sql`tenant_id = ${tenantId}::uuid AND tree_key = 'ORG_REPORTING'`;
    await h.owner.$executeRaw`DELETE FROM hierarchy_closure_history WHERE ${own}`;
    await h.owner.$executeRaw`
      INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
      SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth, ${t.today}::date - 400 FROM hierarchy_closure WHERE ${own}`;
    await h.owner.$executeRaw`
      INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
      SELECT gen_random_uuid(), tenant_id, 'ORG_REPORTING', CASE WHEN substr(employee_code, 5)::int <= ${AREA}
             THEN ${area}::uuid ELSE ${root}::uuid END, id, TRUE, ${t.today}::date - 400
        FROM users WHERE tenant_id = ${tenantId}::uuid AND employee_code LIKE 'FEW-%'`;
    // the marks of all this work: a figure looks each marked day of the period up, and the import marks every one
    await h.owner.$executeRaw`DELETE FROM kpi_dirty_marks`;
  }, 300_000);
  afterAll(async () => h?.close());

  const readSoFar = async (): Promise<Map<string, number>> => {
    // a connection hands in its counts late, also those of the setup above: ask every connection for them now
    const prisma = h.app.get(PrismaService);
    const all = Array.from({ length: 20 }, (_, i) => i);
    await Promise.all(
      all.flatMap(() => [
        prisma.withTenant(
          orgs.large.t.tenantId,
          (tx) => tx.$executeRaw`SELECT pg_stat_force_next_flush(), pg_sleep(0.1)`,
        ),
        h.owner.$executeRaw`SELECT pg_stat_force_next_flush(), pg_sleep(0.1)`,
      ]),
    );
    const rows = await h.owner.$queryRaw<{ t: string; n: number }[]>`
      SELECT t.relname AS t, (t.seq_tup_read
               + COALESCE((SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = t.relid), 0))::float8 AS n
        FROM pg_stat_user_tables t WHERE t.relname = ANY(${TABLES}::text[])`;
    return new Map(rows.map((x) => [x.t, x.n]));
  };

  /** Statistics of all tables gone, as after an import into a new database, and nobody makes new ones meanwhile */
  const forget = async () => {
    const all = Prisma.sql`(SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'i'))`;
    await vacuum('SET (autovacuum_enabled = off)');
    await h.owner.$executeRaw`DELETE FROM pg_statistic WHERE starelid IN ${all}`;
    await h.owner.$executeRaw`UPDATE pg_class SET reltuples = -1, relpages = 0 WHERE oid IN ${all} AND relkind <> 'i'`;
  };
  const vacuum = async (how: string) => {
    const tables = await h.owner.$queryRaw<{ t: string }[]>`
      SELECT oid::regclass::text AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`;
    for (const { t } of tables) await h.owner.$executeRawUnsafe(`ALTER TABLE ${t} ${how}`);
  };

  it.each(['with', 'without'] as const)(
    '%s statistics',
    async (how) => {
      const wrong: string[] = [];
      try {
        const { large, small } = orgs;
        // The plans that other specs left have weeks of their own. With them PostgreSQL expects fewer plans in a week and
        // takes, for an area, those of the asked weeks and not those of its people: a few milliseconds either way, but
        // then the numbers here depended on which specs ran before
        await h.owner.$transaction([
          h.owner.$executeRaw`SET LOCAL session_replication_role = replica`,
          h.owner
            .$executeRaw`DELETE FROM plans WHERE tenant_id NOT IN (${large.t.tenantId}::uuid, ${small.t.tenantId}::uuid)`,
        ]);
        await h.owner.$executeRaw`ANALYZE`;
        if (how === 'without') await forget();
        const [held] = await h.owner.$queryRaw<{ n: number; base: number }[]>`
          SELECT ((SELECT count(*) FROM visits) + (SELECT count(*) FROM plan_items) + (SELECT count(*) FROM plans))::int AS n,
                 ((SELECT count(*) FROM users) + (SELECT count(*) FROM customers) + (SELECT count(*) FROM beats)
                   + (SELECT count(*) FROM node_user_assignments))::int AS base`;
        const all = held!.n;
        // people, customers and beats: a few times all of them, for the names and places; never again for each row
        const few = 4 * held!.base;
        // of a small part its own rows; without statistics each table once. A beat has no index: the period of everybody
        const customerId = (
          await h.owner.customer.findFirstOrThrow({ where: { tenantId: large.t.tenantId, code: 'FEW-7' } })
        ).id;
        for (const code of REPORTS) {
          const part = how === 'with' && !WHOLE.includes(code) ? all / 15 : all;
          for (const [who, org, filters, limit] of [
            ['one person', large, { userId: one }, part],
            ['one customer', large, { customerId }, part],
            ['one beat', large, { beatId: beat }, 3 * all],
            ['an area', large, { nodeId: area }, part],
            ['everybody', large, {}, 3 * all],
            ['a small organization', small, {}, all / 15],
          ] as const) {
            if (WITHOUT[code] === who) continue;
            const before = await readSoFar();
            const period = { from: addDays(large.t.today, -20), to: addDays(large.t.today, -1) };
            const r = await h
              .http()
              .post(`/api/v1/reports/${code}/run`)
              .set(org.admin.headers)
              .send({ filters: { period, ...filters } });
            const by = [...(await readSoFar())]
              .map(([t, x]) => [t, x - before.get(t)!] as const)
              .sort((a, b) => b[1] - a[1]);
            const sum = (of: string[]) => by.reduce((n, [t, x]) => n + (of.includes(t) ? x : 0), 0);
            const [n, base] = [sum(WORK), sum(BASE)];
            const rows = (r.body as { data?: { pagination: { total: number } } }).data?.pagination.total;
            const said = `${n} of ${all} and ${base} of ${held!.base} read (${by
              .slice(0, 4)
              .map((x) => x.join(' '))
              .join(', ')})`;
            process.stdout.write(`[reads] ${code} ${how} ${who}: ${r.status} ${rows} rows, ${said}\n`);
            if (r.status !== 200 || n > limit || base > few)
              wrong.push(`${code}, ${who}: ${r.status}, ${said}, limit ${limit} and ${few}`);
          }
        }
      } finally {
        await vacuum('RESET (autovacuum_enabled)');
        await h.owner.$executeRaw`ANALYZE`;
      }
      expect(wrong).toEqual([]);
    },
    600_000,
  );
});
