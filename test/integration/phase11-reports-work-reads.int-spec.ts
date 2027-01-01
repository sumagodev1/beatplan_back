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

/** More people than a run names one by one (`FEW` of the reader), and an organization far below that */
const [LARGE, SMALL, AREA] = [2_100, 60, 50];
/** The last full week before this day */
const week = (today: string) => {
  const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
  return { from: addDays(monday, -7), to: addDays(monday, -1) };
};
const REPORTS = ['RPT-14', 'RPT-15', 'RPT-16', 'RPT-17', 'RPT-18', 'RPT-21', 'RPT-23', 'RPT-24'];
/** Reports that have this filter; without an entry all of them */
const ONLY: Record<string, string[]> = {
  'one person': ['RPT-14', 'RPT-15', 'RPT-18', 'RPT-21', 'RPT-23', 'RPT-24'],
  'one customer': ['RPT-15'],
  '50 people': REPORTS.filter((x) => x !== 'RPT-21'),
  'the top node': REPORTS.filter((x) => x !== 'RPT-21'),
  'a manager of everybody': ['RPT-14', 'RPT-16', 'RPT-23'],
  'a manager of 50 people': ['RPT-14', 'RPT-16', 'RPT-23'],
};
/** What a manager needs for the reports of figures: location data is open to them for their own people only */
const MANAGER = [
  ...['portal.org.access', 'report.standard.view', 'visit.record.view', 'att.record.view', 'customer.record.view'],
  ...['task.record.view', 'gps.timeline.view', 'target.record.view'],
];
type Org = Awaited<ReturnType<typeof seedTestTenant>>;

/**
 * How many rows the reports of work and of figures read, as phase11-reports-few-people does for the planned work: about
 * few people not what the others have, and for everybody not again for each row, with and without statistics.
 */
describeDb('Phase 11 — how much a report of work or figures reads', () => {
  let h: Harness;
  const orgs = {} as Record<'large' | 'small' | 'boss' | 'lead', { t: Org; admin: WebSession }>;
  let one: string;
  let areas: { org: string; territory: string };

  /**
   * The same people, every fifth day: a visit, a task, an approval request with one step, two audit entries and a claim of
   * one item; and the figures of each of the 60 days, and a target of each person for the last full week.
   */
  const fillWork = async (t: Org, area: { org: string; territory: string }, few: number) => {
    const { tenantId, today } = t;
    const version = async (key: string) =>
      h.owner.workflowDefinition.findFirstOrThrow({ where: { tenantId, key, isPublished: true } });
    const state = async (key: string, category: string) => {
      const wf = await version(key);
      const { states } = wf.definition as { states: { code: string; category: string }[] };
      return { version: wf.version, code: states.find((x) => x.category === category)!.code };
    };
    const task = await state('task', 'DONE');
    const claim = await state('expense_claim', 'IN_PROGRESS');
    const target = await version('target');
    const types = await h.owner.masterValue.findMany({ where: { tenantId, list: { key: 'target_type' } } });
    const type = types.find((x) => (x.metadata as { kpiKey?: string }).kpiKey === 'completed_visits')!.code;
    const [org, territory] = [t.nodeIds.ORG_REPORTING!.root!, t.nodeIds.TERRITORY!.root!];
    const id = Prisma.sql`${tenantId}::uuid`;
    const people = Prisma.sql`(SELECT x.id, substr(x.employee_code, 5)::int AS n FROM users x
      WHERE x.tenant_id = ${id} AND x.employee_code LIKE 'FEW-%')`;
    const days = Prisma.sql`(SELECT gen_random_uuid() AS a, gen_random_uuid() AS b, u.id AS user_id, u.n * 12 + d AS g,
      ${today}::date - 5 * d - 1 - u.n % 5 AS date FROM ${people} u CROSS JOIN generate_series(0, 11) d)`;
    await h.owner.$transaction(
      async (tx) => {
        // the marks of the figures would make every day of everybody a live one
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.$executeRaw`
          INSERT INTO user_roles (id, tenant_id, user_id, role_id)
          SELECT gen_random_uuid(), ${id}, u.id, (SELECT id FROM roles WHERE tenant_id = ${id} ORDER BY key LIMIT 1)
            FROM ${people} u`;
        // customers all over the territories
        await tx.$executeRaw`
          UPDATE customers c SET territory_node_id = n.id
            FROM (SELECT id, row_number() OVER (ORDER BY code) AS i, count(*) OVER () AS of FROM hierarchy_nodes
                   WHERE tenant_id = ${id} AND tree_key = 'TERRITORY') n
           WHERE c.tenant_id = ${id} AND c.code LIKE 'FEW-%' AND n.i = 1 + substr(c.code, 5)::int % n.of`;
        // without them the table holds only what other specs left: on one or two pages PostgreSQL rightly reads them all for
        // each customer (40 visits x 500 customers x 3), cheap, but counted in rows it looked like a fault of the reports
        await tx.$executeRaw`
          INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, status, completed_at)
          SELECT m.a, ${id}, c.id, m.user_id, m.date, 'COMPLETED', m.date + interval '9 hours'
            FROM ${days} m JOIN customers c ON c.tenant_id = ${id} AND c.code = 'FEW-' || (1 + m.g % 500)`;
        await tx.$executeRaw`
          INSERT INTO tasks (id, tenant_id, batch_id, title, category_code, due_at, assignee_user_id, customer_id, status,
                             workflow_version, closed_at)
          SELECT m.a, ${id}, m.b, 'Task ' || m.g, 'OTHER', m.date + interval '10 hours', m.user_id, c.id, ${task.code},
                 ${task.version}, m.date + interval '9 hours'
            FROM ${days} m JOIN customers c ON c.tenant_id = ${id} AND c.code = 'FEW-' || (1 + m.g % 500)`;
        await tx.$executeRaw`
          WITH m AS MATERIALIZED (SELECT * FROM ${days} x), r AS (
            INSERT INTO approval_requests (id, tenant_id, rule_key, rule_version, entity_key, record_id, record_version,
                                           title, action, requester_user_id, status, step_count, decided_at, created_at)
            SELECT a, ${id}, 'x', 1, 'plan', b, 1, 'Request ' || g, 'x', user_id, 'APPROVED', 1,
                   date + interval '12 hours', date + interval '9 hours' FROM m)
          INSERT INTO approval_steps (id, tenant_id, request_id, step_index, mode, status, started_at, due_at, decided_at)
          SELECT b, ${id}, a, 0, 'ANY', 'APPROVED', date + interval '9 hours', date + interval '11 hours',
                 date + interval '12 hours' FROM m`;
        await tx.$executeRaw`
          INSERT INTO audit_logs (id, tenant_id, actor_user_id, action, entity, entity_id, created_at)
          SELECT gen_random_uuid(), ${id}, m.user_id, 'x.changed', e,
                 (CASE WHEN e = 'user' THEN m.user_id ELSE m.a END)::text, m.date + interval '9 hours'
            FROM ${days} m CROSS JOIN unnest(ARRAY['user', 'task']) e`;
        await tx.$executeRaw`
          WITH m AS MATERIALIZED (SELECT * FROM ${days} x), c AS (
            INSERT INTO expense_claims (id, tenant_id, number, user_id, period_from, period_to, status, workflow_version,
                                        currency, total_amount, submitted_at)
            SELECT a, ${id}, 'FEW-' || g, user_id, date, date, ${claim.code}, ${claim.version}, 'INR', 100, date FROM m)
          INSERT INTO expense_items (id, tenant_id, claim_id, type_code, date, amount)
          SELECT b, ${id}, a, 'TRAVEL', date, 100 FROM m`;
        await tx.$executeRaw`SELECT ensure_kpi_fact_partitions((${today}::date - 65)::date, 4)`;
        await tx.$executeRaw`
          INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, territory_node_id, planned_visits,
                                       planned_to_date, completed_visits, completed_planned_visits, tasks_due, tasks_closed)
          SELECT ${id}, u.id, ${today}::date - g, 'LIVE',
                 CASE WHEN u.n <= ${few}::int THEN ${area.org}::uuid ELSE ${org}::uuid END,
                 CASE WHEN u.n <= ${few}::int THEN ${area.territory}::uuid ELSE ${territory}::uuid END, 8, 8, 7, 6, 2, 1
            FROM ${people} u CROSS JOIN generate_series(1, 60) g`;
        await tx.$executeRaw`
          WITH made AS (
            INSERT INTO targets (id, tenant_id, period_id, node_id, type_code, value, status, workflow_version)
            SELECT gen_random_uuid(), ${id}, pp.id, n.id, ${type}, 1000, 'PUBLISHED', ${target.version}
              FROM planning_periods pp CROSS JOIN unnest(ARRAY[${org}, ${area.org}]::uuid[]) AS n(id)
             WHERE pp.tenant_id = ${id} AND pp.kind = 'WEEK' AND pp.start_date = ${week(today).from}::date
            RETURNING id, node_id)
          INSERT INTO target_allocations (id, tenant_id, target_id, user_id, value)
          SELECT gen_random_uuid(), ${id}, t.id, u.id, 10 FROM ${people} u
            JOIN made t ON t.node_id = CASE WHEN u.n <= ${few}::int THEN ${area.org}::uuid ELSE ${org}::uuid END`;
      },
      { timeout: 120_000 },
    );
    await nothingOpen(tenantId);
    const night = { rolloverDay: new Date(`${today}T00:00:00Z`) };
    await h.owner.kpiFactState.upsert({ where: { tenantId }, create: { tenantId, ...night }, update: night });
  };

  /** Work that the job has not added up yet is calculated by the answer itself: not what is measured here */
  const nothingOpen = async (tenantId: string) => {
    for (const x of ['kpi_dirty_marks', 'kpi_range_marks', 'kpi_period_marks'])
      await h.owner.$executeRawUnsafe(`DELETE FROM ${x} WHERE tenant_id = '${tenantId}'`);
  };

  /** The people, and 500 customers for all of them */
  const fill = async (t: Org, people: number) => {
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
      INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date)
      SELECT gen_random_uuid(), ${id}, 'WEEK', d, d + interval '6 days'
        FROM generate_series(date_trunc('week', ${t.today}::date - 63), ${t.today}::date, interval '7 days') d
      ON CONFLICT DO NOTHING`);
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
    const { tenantId } = orgs.large.t;
    one = (await h.owner.user.findFirstOrThrow({ where: { tenantId, employeeCode: 'FEW-7' } })).id;
    // an area of 50 people in both trees, there since before the period; that of the small organization has nobody
    for (const [name, few] of [
      ['large', AREA],
      ['small', 0],
    ] as const) {
      const org = orgs[name].t;
      const area = { org: '', territory: '' };
      for (const [tree, key] of [
        ['ORG_REPORTING', 'org'],
        ['TERRITORY', 'territory'],
      ] as const) {
        const root = org.nodeIds[tree]!.root!;
        const above = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: root } });
        const node = await h.owner.hierarchyNode.create({
          data: {
            tenantId: org.tenantId,
            treeKey: tree,
            levelId: above.levelId,
            parentId: root,
            code: `FEW-${key}`,
            name: 'Area',
          },
        });
        area[key] = node.id;
        // a tree of the size that belongs to so many people
        await h.owner.$executeRaw`
          INSERT INTO hierarchy_nodes (id, tenant_id, tree_key, level_id, parent_id, code, name, updated_at)
          SELECT gen_random_uuid(), ${org.tenantId}::uuid, ${tree}, ${above.levelId}::uuid, ${root}::uuid,
                 ${`FEW-${key}-`} || g, 'Node ' || g, now() FROM generate_series(1, ${name === 'large' ? 400 : 10}::int) g`;
        await h.app.get(PrismaService).withTenant(org.tenantId, (tx) => closureRebuildTree(tx, org.tenantId, tree));
        const own = Prisma.sql`tenant_id = ${org.tenantId}::uuid AND tree_key = ${tree}`;
        await h.owner.$executeRaw`DELETE FROM hierarchy_closure_history WHERE ${own}`;
        await h.owner.$executeRaw`
          INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
          SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth, ${org.today}::date - 400
            FROM hierarchy_closure WHERE ${own}`;
      }
      await h.owner.$executeRaw`
        INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
        SELECT gen_random_uuid(), tenant_id, 'ORG_REPORTING', CASE WHEN substr(employee_code, 5)::int <= ${few}::int
               THEN ${area.org}::uuid ELSE ${org.nodeIds.ORG_REPORTING!.root!}::uuid END, id, TRUE, ${org.today}::date - 400
          FROM users WHERE tenant_id = ${org.tenantId}::uuid AND employee_code LIKE 'FEW-%'`;
      await fillWork(org, area, few);
      if (name === 'large') areas = area;
    }
    const { t } = orgs.large;
    const places = { boss: t.nodeIds.ORG_REPORTING!.root!, lead: areas.org };
    for (const [i, k] of (['boss', 'lead'] as const).entries()) {
      const mobile = `900000784${i}`;
      await addFixViewer(h, { tenantId: t.tenantId, T: t } as unknown as KpiFix, {
        ...{ name: `Manager ${k}`, mobile, grants: [{ scope: 'REPORTING_SUBTREE', keys: MANAGER }] },
        places: [['ORG_REPORTING', places[k], addDays(t.today, -400)]],
      });
      orgs[k] = { t, admin: await webLogin(h, t.code, mobile, DEMO_PASSWORD) };
    }
    await nothingOpen(t.tenantId);
  }, 300_000);
  afterAll(async () => h?.close());

  /** Rows read so far, by table (a part of a table counts for the table) */
  const readByTable = async (): Promise<Map<string, number>> => {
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
      SELECT COALESCE((SELECT inhparent::regclass::text FROM pg_inherits WHERE inhrelid = t.relid), t.relname) AS t,
             sum(t.seq_tup_read
               + COALESCE((SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = t.relid), 0))::float8 AS n
        FROM pg_stat_user_tables t WHERE t.schemaname = 'public' GROUP BY 1`;
    return new Map(rows.map((r) => [r.t, r.n]));
  };

  /** Without statistics this reads a tree of 400 nodes again for each person (about a second for 2 100): times all rows */
  const TREE_AGAIN: Partial<Record<string, number>> = { 'RPT-14': 5 };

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
        // of changes of customers this spec has none. The hundred that other specs leave are two pages, which PostgreSQL
        // rightly reads whole for each customer: cheap, but counted in rows it looked like a fault of the reports
        await h.owner.$transaction([
          h.owner.$executeRaw`SET LOCAL session_replication_role = replica`,
          h.owner.$executeRaw`DELETE FROM customer_history`,
        ]);
        // an index still counts rows that were deleted above
        await h.owner.$executeRaw`VACUUM ANALYZE`;
        const [held] = await h.owner.$queryRaw<{ n: number }[]>`
          SELECT sum(reltuples)::float8 AS n FROM pg_class
           WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND reltuples > 0`;
        // each table a few times at most, never again for each row; of a small part a share. Without statistics a small part
        // may read each table once
        const all = held!.n;
        const part = how === 'with' ? all / 2 : 1.5 * all;
        if (how === 'without') await forget();
        const { large, small, boss, lead } = orgs;
        const customerId = (
          await h.owner.customer.findFirstOrThrow({ where: { tenantId: large.t.tenantId, code: 'FEW-7' } })
        ).id;
        for (const code of REPORTS) {
          const whole = (how === 'without' ? (TREE_AGAIN[code] ?? 2) : 2) * all;
          for (const [who, org, filters, limit] of [
            ['one person', large, { userId: one }, part],
            ['one customer', large, { customerId }, part],
            [
              '50 people',
              large,
              code === 'RPT-17' ? { territoryNodeId: areas.territory } : { nodeId: areas.org },
              part,
            ],
            ['everybody', large, {}, whole],
            [
              'the top node',
              large,
              code === 'RPT-17'
                ? { territoryNodeId: large.t.nodeIds.TERRITORY!.root! }
                : { nodeId: large.t.nodeIds.ORG_REPORTING!.root! },
              whole,
            ],
            ['a manager of everybody', boss, {}, whole],
            ['a manager of 50 people', lead, {}, part],
            ['a small organization', small, {}, all / 5],
          ] as const) {
            if (ONLY[who] && !ONLY[who].includes(code)) continue;
            const before = await readByTable();
            const { today } = large.t;
            const period = code === 'RPT-23' ? week(today) : { from: addDays(today, -20), to: addDays(today, -1) };
            const r = await h
              .http()
              .post(`/api/v1/reports/${code}/run`)
              .set(org.admin.headers)
              .send({ filters: { period, ...filters } });
            const by = [...(await readByTable())]
              .map(([t, n]) => [t, n - (before.get(t) ?? 0)] as const)
              .sort((a, b) => b[1] - a[1]);
            const n = by.reduce((sum, [, x]) => sum + x, 0);
            const rows = (r.body as { data?: { pagination: { total: number } } }).data?.pagination.total;
            const said = `${n > limit ? `MORE than ${Math.round(limit)}: ` : ''}${rows ?? JSON.stringify(r.body).slice(0, 150)} rows, read ${n} (${by
              .slice(0, 6)
              .map((x) => x.join(' '))
              .join(', ')})`;
            process.stdout.write(`[work] ${code} ${how} ${who}: ${r.status} ${said}\n`);
            if (r.status !== 200 || n > limit) wrong.push(`${code}, ${who}: ${r.status}, ${said}`);
          }
        }
      } finally {
        await vacuum('RESET (autovacuum_enabled)');
        await h.owner.$executeRaw`ANALYZE`;
      }
      expect(wrong).toEqual([]);
    },
    900_000,
  );

  it('RPT-24: the claims of one person are those of them in the answer for everybody', async () => {
    // for few people the items are looked up claim by claim, for many those of the period are read first
    const { tenantId, today } = orgs.large.t;
    const people = { one, other: '' };
    people.other = (await h.owner.user.findFirstOrThrow({ where: { tenantId, employeeCode: 'FEW-8' } })).id;
    /** Days before today; the period is 20 to 1. A claim stands at its first item, one without an item at its start */
    const CLAIMS: [name: string, start: number, items: number[], stands: boolean][] = [
      ['item inside, start before', 30, [5], true],
      ['two items inside', 6, [6, 5], true],
      ['item after its start, both inside', 9, [3], true],
      ['no item, start inside', 4, [], true],
      ['no item, start before', 25, [], false],
      ['first item before, second inside', 8, [22, 8], false],
      ['item today, start inside', 7, [0], false],
    ];
    const like = await h.owner.expenseClaim.findFirstOrThrow({ where: { tenantId, userId: one } });
    const day = (ago: number) => new Date(`${addDays(today, -ago)}T00:00:00Z`);
    // more than any other claim, so that they are the first rows of everybody
    for (const [n, userId] of Object.entries(people)) {
      await h.owner.expenseClaim.updateMany({ where: { tenantId, userId }, data: { totalAmount: 500 } });
      for (const [name, start, items] of CLAIMS) {
        const { currency, status, workflowVersion } = like;
        const claim = await h.owner.expenseClaim.create({
          data: {
            ...{ tenantId, userId, number: `${n}: ${name}`, totalAmount: 900, currency, status, workflowVersion },
            ...{ periodFrom: day(start), periodTo: day(0) },
          },
        });
        await h.owner.expenseItem.createMany({
          data: items.map((ago, i) => ({
            ...{ tenantId, claimId: claim.id, typeCode: `TYPE_${i}`, date: day(ago), amount: 450 },
          })),
        });
      }
    }
    const rows = async (filters: object) => {
      const r = await h
        .http()
        .post('/api/v1/reports/RPT-24/run')
        .set(orgs.large.admin.headers)
        .send({
          columns: ['claim', 'person', 'item_date', 'type', 'claimed', 'distance', 'receipt', 'state', 'pending'],
          filters: { period: { from: addDays(today, -20), to: addDays(today, -1) }, ...filters },
          sort: { key: 'claimed', dir: 'DESC' },
          pageSize: 100,
        });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const { rows: list, pagination } = r.body.data as {
        rows: { key: string; cells: Record<string, unknown> }[];
        pagination: { total: number };
      };
      return { list: list.sort((a, b) => a.key.localeCompare(b.key)), total: pagination.total };
    };
    const all = await rows({});
    expect(all.total).toBeGreaterThan(8_000);
    expect(all.list.some((r) => Number(r.cells.claimed) === 100)).toBe(true);
    for (const [userId, name, n] of [
      [people.one, 'Person 7', 'one'],
      [people.other, 'Person 8', 'other'],
    ] as const) {
      const own = await rows({ userId });
      expect(own.list).toEqual(all.list.filter((r) => (r.cells.person as { name: string }).name === name));
      expect(own.total).toBe(own.list.length);
      const made = own.list.map((r) => String(r.cells.claim)).filter((x) => x.startsWith(`${n}: `));
      expect(made.sort()).toEqual(CLAIMS.flatMap(([x, , , stands]) => (stands ? [`${n}: ${x}`] : [])).sort());
      expect(own.list.length).toBeGreaterThan(made.length);
    }
  }, 120_000);
});
