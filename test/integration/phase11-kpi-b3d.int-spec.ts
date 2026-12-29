import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { addDays, type IsoDay, todayIn } from '../../src/common/dates.js';
import { FactsBackfill } from '../../src/insights/facts/backfill.js';
import { FactsReader } from '../../src/insights/facts/facts-reader.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { FactsRetention, monthsBefore } from '../../src/insights/facts/retention.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant, webLogin } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const TZ = 'Asia/Kolkata';
const monthOf = (d: IsoDay) => `${d.slice(0, 7)}-01`;

/** B3d (PHASE11_CONTRACT §2.6): backfill, retention, monthly node sums, productive again when a task closes. */
describeDb('Phase 11 B3d — backfill, retention, node months, productive', () => {
  let h: Harness;
  let job: InsightsFactsJob;
  const today = todayIn(TZ);

  beforeAll(async () => {
    h = await createHarness();
    job = h.app.get(InsightsFactsJob);
  }, 120_000);

  const policy = async (tenantId: string, patch: Record<string, Record<string, unknown>>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    for (const [k, v] of Object.entries(patch)) pd[k] = { ...(pd[k] ?? {}), ...v };
    await h.owner.tenant.update({ where: { id: tenantId }, data: { policyDefaults: pd as never } });
  };
  const state = async (tenantId: string) =>
    (
      await h.owner.$queryRaw<
        { from: string | null; user: string | null; done: boolean; pdone: boolean; rday: string | null }[]
      >`SELECT backfill_from::text AS "from", backfill_user::text AS "user", backfill_done_at IS NOT NULL AS done,
               productive_done_at IS NOT NULL AS pdone, retention_day::text AS rday
          FROM kpi_fact_state WHERE tenant_id = ${tenantId}::uuid`
    )[0];
  afterAll(async () => {
    await h?.close();
  });

  it.each([
    ['ensure_kpi_fact_partitions', 'kpi_daily_facts_p', 36],
    ['ensure_location_partitions', 'location_samples_p', 24],
  ])('two sessions that create the same new partitions at once both succeed (%s)', async (fn, prefix) => {
    // months far ahead that no step has created: 12 sessions of the API role at the same moment
    const from = fn === 'ensure_location_partitions' ? '2032-03-01' : '2033-03-01';
    const clients = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const x = new pg.Client({ connectionString: inject('appUrl') });
        await x.connect();
        await x.query(`SET statement_timeout = '30s'`);
        return x;
      }),
    );
    try {
      const r = await Promise.allSettled(clients.map((x) => x.query(`SELECT ${fn}('${from}'::date, 3) AS n`)));
      expect(r.filter((x) => x.status === 'rejected').map((x) => String(x.reason))).toEqual([]);
      const made = r.map((x) => (x.status === 'fulfilled' ? Number(x.value.rows[0].n) : 0));
      expect(made.reduce((a, b) => a + b, 0)).toBe(3);
    } finally {
      await Promise.all(clients.map((x) => x.end()));
    }
    const ym = from.slice(0, 4);
    const [t] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_class WHERE relname = ANY(${[`${prefix}${ym}03`, `${prefix}${ym}04`, `${prefix}${ym}05`]})`;
    expect(Number(t!.n)).toBe(3);
  });

  // ───────────────────────────── backfill ─────────────────────────────

  it('backfill: productive first, then the days newest first; it stops after a chunk and goes on at the next person', async () => {
    const A = await seedTestTenant(h, 'B3DB');
    const T = A.tenantId;
    const first = addDays(today, -12);
    await h.owner.tenant.update({ where: { id: T }, data: { createdAt: new Date(`${first}T06:00:00+05:30`) } });
    await h.owner.user.updateMany({ where: { tenantId: T }, data: { createdAt: new Date(`${first}T07:00:00+05:30`) } });
    // a person who came later counts only from their first day
    await h.owner.user.update({
      where: { id: A.managerId },
      data: { createdAt: new Date(`${addDays(today, -5)}T07:00:00+05:30`) },
    });
    await policy(T, { gps: { rawRetentionDays: 7 } });
    // a visit completed before the upgrade, with a productive outcome, still stored as not productive
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'visit', isPublished: true },
    });
    const doneState = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === 'DONE',
    )!.code;
    const vday = addDays(today, -8);
    const vid = randomUUID();
    await h.owner.visit.create({
      data: {
        id: vid,
        tenantId: T,
        customerId: A.customerIds[0]!,
        userId: A.userId,
        plannedDate: D(vday),
        status: doneState,
        workflowVersion: w.version,
        outcome: 'ORDER',
        completedAt: new Date(`${vday}T11:00:00+05:30`),
        productive: false,
      },
    });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    expect(await h.app.get(PrismaService).withTenant(T, (tx) => h.app.get(FactsReader).filled(tx))).toEqual({
      from: null,
      done: false,
    });
    const b = h.app.get(FactsBackfill);
    const f = h.app.get(FactsService);
    const keep = { ...f.limits, budget: b.limits.budgetMs };
    b.limits.budgetMs = 0; // one chunk per run
    Object.assign(f.limits, { min: 1, max: 3, first: 3 });
    const seen: { from: string | null; user: string | null }[] = [];
    try {
      let runs = 0;
      for (; runs < 200; runs++) {
        await job.runTenant(T, { day: today, hhmm: '00:30', only: ['backfill'] });
        const s = (await state(T))!;
        seen.push({ from: s.from, user: s.user });
        if (runs === 0) {
          // the first run fills visits.productive and nothing else
          expect(s.pdone).toBe(true);
          expect((await h.owner.visit.findUniqueOrThrow({ where: { id: vid } })).productive).toBe(true);
        }
        if (s.done) break;
      }
      expect(runs).toBeLessThan(200);
    } finally {
      b.limits.budgetMs = keep.budget;
      Object.assign(f.limits, { min: keep.min, max: keep.max, first: keep.first });
    }
    // stopped inside a day and went on there
    expect(seen.some((x) => x.user)).toBe(true);
    // newest first: the frontier only moves back
    const froms = seen.map((x) => x.from).filter((x): x is string => !!x);
    expect([...froms].sort().reverse()).toEqual(froms);
    expect((await state(T))!.from).toBe(first);
    expect(await h.app.get(PrismaService).withTenant(T, (tx) => h.app.get(FactsReader).filled(tx))).toEqual({
      from: first,
      done: true,
    });
    // every person-day from their first day to the day before yesterday, once, nothing else
    const want = await h.owner.$queryRaw<{ k: string }[]>`
      SELECT u.id::text || '|' || d::date::text AS k FROM users u
       CROSS JOIN generate_series(${first}::date, ${addDays(today, -2)}::date, INTERVAL '1 day') d
       WHERE u.tenant_id = ${T}::uuid AND (u.created_at AT TIME ZONE ${TZ})::date <= d::date ORDER BY 1`;
    const got = await h.owner.$queryRaw<{ k: string }[]>`
      SELECT user_id::text || '|' || date::text AS k FROM kpi_daily_facts
       WHERE tenant_id = ${T}::uuid AND edition = 'LIVE' AND date < ${addDays(today, -1)}::date ORDER BY 1`;
    expect(got.map((r) => r.k)).toEqual(want.map((r) => r.k));
    expect(got.some((r) => r.k.startsWith(`${A.managerId}|${addDays(today, -6)}`))).toBe(false);
    const row = (d: IsoDay) =>
      h.owner.kpiDailyFact.findFirstOrThrow({ where: { tenantId: T, userId: A.userId, date: D(d), edition: 'LIVE' } });
    // the productive visit counts on its day
    expect((await row(vday)).productiveVisits).toBe(1);
    // positions deleted (older than gps.rawRetentionDays = 7): NULL minutes, never 0; distance 0 without a summary
    const old = await row(addDays(today, -9));
    expect([old.expectedMinutes, old.trackedMinutes]).toEqual([null, null]);
    expect(Number(old.distanceKm)).toBe(0);
    const recent = await row(addDays(today, -3));
    expect(recent.expectedMinutes).not.toBeNull();
    // a further run does nothing
    expect(await job.runTenant(T, { day: today, hhmm: '00:30', only: ['backfill'] })).toEqual({});
  });
});
