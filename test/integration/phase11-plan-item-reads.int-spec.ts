import { orElse } from '../../src/prisma/or-else.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness } from '../support/harness.js';

/** Planned visits of colleagues, that none of these requests is about */
const OTHERS = 20_000;
const MINE = 15;

/**
 * What a request about a few visits reads of the planned work of the organization. A condition that PostgreSQL uses no
 * index for because of the row-level security (`orElse`) read all of it, for each visit: moving 20 visits took 5 s in an
 * organization of 5,000 people, submitting a plan 3 s.
 */
describeDb('Phase 11 — planned work that is read for a few visits', () => {
  let h: Harness;
  let f: HandoverFixture;
  beforeAll(async () => {
    h = await createHarness();
    f = await handoverFixture(h, 'PIR', { customers: 40 });
    // the colleague works below the manager too, who approves weekly plans
    const { nodeId } = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { userId: f.first, treeKey: 'ORG_REPORTING', effectiveTo: null },
    });
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: f.taker, treeKey: 'ORG_REPORTING' },
      data: { nodeId },
    });
    // 50 a week, as people plan them: with all of them in one plan, reading the whole table would be right
    const later = shift(f.mon, 35);
    const made = await h.owner.$executeRaw`
      WITH weeks AS (
        INSERT INTO planning_periods (id, tenant_id, kind, start_date, end_date)
        SELECT gen_random_uuid(), ${f.A.tenantId}::uuid, 'WEEK', ${later}::date + 7 * g, ${later}::date + 7 * g + 6
          FROM generate_series(1, ${OTHERS / 50}) g RETURNING id, start_date),
      theirs AS (
        INSERT INTO plans (id, tenant_id, period_id, kind, owner_user_id, status, workflow_version)
        SELECT gen_random_uuid(), ${f.A.tenantId}::uuid, w.id, 'WEEK', ${f.third}::uuid, ${f.planLive.status}, ${f.planLive.workflowVersion}
          FROM weeks w RETURNING id, tenant_id, period_id, owner_user_id)
      INSERT INTO plan_items (id, tenant_id, plan_id, user_id, date, item_type, state, customer_id)
      SELECT gen_random_uuid(), t.tenant_id, t.id, t.owner_user_id, w.start_date + g % 6, 'VISIT', 'PLANNED', ${f.customers[0]}::uuid
        FROM theirs t JOIN weeks w ON w.id = t.period_id CROSS JOIN generate_series(1, 50) g`;
    expect(made).toBe(OTHERS);
    await h.owner.$executeRaw`ANALYZE plans`;
    await h.owner.$executeRaw`ANALYZE plan_items`;
  }, 120_000);
  afterAll(async () => h?.close());

  const readSoFar = async (): Promise<number> => {
    // a connection hands in its counts late, also those of the setup above: ask every connection for them now
    const prisma = h.app.get(PrismaService);
    await Promise.all(
      Array.from({ length: 20 }).flatMap(() => [
        prisma.withTenant(f.A.tenantId, (tx) => tx.$executeRaw`SELECT pg_stat_force_next_flush(), pg_sleep(0.1)`),
        h.owner.$executeRaw`SELECT pg_stat_force_next_flush(), pg_sleep(0.1)`,
      ]),
    );
    const [r] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT (t.seq_tup_read + (SELECT sum(i.idx_tup_read) FROM pg_stat_user_indexes i WHERE i.relid = t.relid))::float8 AS n
        FROM pg_stat_user_tables t WHERE t.relname = 'plan_items'`;
    return r!.n;
  };
  const costs = async (
    name: string,
    limit: number,
    ask: () => Promise<{ status: number; body: { error?: unknown } }>,
  ) => {
    const before = await readSoFar();
    const r = await ask();
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    const n = (await readSoFar()) - before;
    process.stdout.write(`[reads] ${name}: ${n} planned items\n`);
    expect(n, `${name}: planned items read`).toBeLessThan(limit);
  };
  const version = async (id: string) => (await h.owner.plan.findUniqueOrThrow({ where: { id } })).version;
  /** A week of somebody with some visits on its Tuesday; `at` = days after the first Monday */
  const week = async (owner: string, at: number, state = f.planLive) => {
    const id = await f.plan(owner, 'WEEK', shift(f.mon, at), state);
    const items: string[] = [];
    for (let k = 0; k < MINE; k++) items.push((await f.work(id, owner, shift(f.mon, at + 1), f.customers[k]!)).itemId);
    return { id, items };
  };

  it('the wording that an index serves says the same as COALESCE', async () => {
    const [r] = await h.owner.$queryRaw<{ n: number; same: boolean }[]>`
      SELECT count(*)::int AS n, bool_and(${orElse('v.a', 'v.b')} IS NOT DISTINCT FROM COALESCE(v.a, v.b)) AS same
        FROM (VALUES (1, 2), (NULL, 2), (1, NULL), (NULL, NULL)) v(a, b)`;
    expect(r).toEqual({ n: 4, same: true });
  });

  it('moving visits to a colleague', async () => {
    const mine = await week(f.first, 0);
    await f.plan(f.taker, 'WEEK', f.mon);
    const body = { action: 'REASSIGN', userId: f.taker, reason: 'Help', itemIds: mine.items };
    const v = await version(mine.id);
    await costs('move', OTHERS, async () => f.post(`/plans/${mine.id}/items/move`, { ...body, version: v }));
  }, 60_000);

  it('submitting a plan', async () => {
    const mine = await week(f.taker, 14, f.planDraft);
    const body = { version: await version(mine.id), action: 'submit' };
    await costs('submit', OTHERS, async () => f.post(`/plans/${mine.id}/transitions`, body));
  }, 60_000);

  it('handing over the visits of somebody who leaves', async () => {
    await week(f.first, 21);
    // one statement reads them once for the hand-over, whatever the number of its visits
    await costs('hand-over', 2 * OTHERS, async () => f.handOver(f.first, f.taker));
  }, 60_000);
});
