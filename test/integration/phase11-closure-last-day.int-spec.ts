import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { subjectOf } from '../fixtures/kpi-fix-expected.js';
import { buildKpiFix, FIX, type KpiFix } from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

/**
 * P11-B198 (web review): a week closed on its LAST day — by hand during the day, or by the night job after
 * weekCloseTime before midnight — is frozen as if that day were over: all days of a closed week count as past
 * (`planned_to_date`, §2.4). Closed after midnight it gives the same. The stored rows, the closure's page and the
 * figures of the reports say the same; the live figures of the day itself go by the real day.
 */
type Case = { code: string; timeZone: string; now: string; how: 'HAND' | 'JOB'; day: string; hhmm: string };
const CASES: Case[] = [
  // by hand on Sunday 13:30 in India
  { code: 'KL1', timeZone: 'Asia/Kolkata', now: '2027-01-10T08:00:00.000Z', how: 'HAND', day: FIX.to, hhmm: '13:30' },
  // the job after midnight in India (the closure of before this fix)
  { code: 'KL2', timeZone: 'Asia/Kolkata', now: '2027-01-10T19:00:00.000Z', how: 'JOB', day: FIX.today, hhmm: '00:30' },
  // the job on Sunday 23:30 in New York (after weekCloseTime, still the last day there; Monday 04:30 by the clock of UTC)
  {
    code: 'KL3',
    timeZone: 'America/New_York',
    now: '2027-01-11T04:30:00.000Z',
    how: 'JOB',
    day: FIX.to,
    hhmm: '23:30',
  },
];

describeDb('Phase 11 — a week closed on its last day counts all its days as past (P11-B198)', () => {
  let h: Harness;
  const fx: Record<string, { f: KpiFix }> = {};

  beforeAll(async () => {
    h = await createHarness();
    for (const c of CASES) {
      const f = await buildKpiFix(
        h,
        c.code,
        (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
        async (s, _m, p, body) =>
          h
            .http()
            .post(`/api/v1${p}`)
            .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
            .send(body),
      );
      await h.owner.tenant.update({ where: { id: f.tenantId }, data: { timezone: c.timeZone } });
      // two visits of A on the last day of the week that nobody went to yet: planned, not settled
      const seed = await h.owner.$queryRaw<{ plan_id: string; customer_id: string }[]>`
        SELECT i.plan_id::text, i.customer_id::text FROM plan_items i JOIN plans p ON p.id = i.plan_id
         WHERE i.tenant_id = ${f.tenantId}::uuid AND i.user_id = ${f.users.A}::uuid AND i.item_type = 'VISIT'
           AND p.kind = 'WEEK' AND p.period_id = ${f.periods.week}::uuid AND i.deleted_at IS NULL
           AND i.customer_id IS NOT NULL
         ORDER BY i.date, i.id LIMIT 2`;
      expect(seed.length).toBe(2);
      for (const [n, x] of seed.entries())
        await h.owner.planItem.create({
          data: {
            tenantId: f.tenantId,
            planId: x.plan_id,
            itemType: 'VISIT',
            userId: f.users.A,
            customerId: x.customer_id,
            date: new Date(`${FIX.to}T00:00:00Z`),
            sequence: 90 + n,
            state: 'PLANNED',
          },
        });
      fx[c.code] = { f };
    }
  }, 600_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  /** at the moment of the case (the clock of the organization), as the web or the job would */
  const close = async (c: Case, admin: Record<string, string>) => {
    const { f } = fx[c.code]!;
    if (c.how === 'HAND') {
      // through the route, as the web closes a week early: its "today" is the organization's day (the last one)
      const r = await h
        .http()
        .post('/api/v1/admin/planning/weeks/close')
        .set({ ...admin, 'Idempotency-Key': randomUUID() })
        .send({ periodId: f.periods.week });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    } else {
      const out = await h.app
        .get(PrismaService)
        .withTenant(f.tenantId, (t) => h.app.get(WeekClosureService).dueClosures(t, f.tenantId, c.day, c.hhmm));
      expect(out.weeksClosed).toBe(1);
    }
  };

  const read = async (c: Case, admin: Record<string, string>) => {
    const { f } = fx[c.code]!;
    const stored = await h.owner.$queryRaw<{ planned: number; planned_to_date: number; adherence: string | null }[]>`
      SELECT s.planned, s.planned_to_date, s.adherence_pct::text AS adherence FROM week_summaries s
       WHERE s.tenant_id = ${f.tenantId}::uuid AND s.period_id = ${f.periods.week}::uuid AND s.user_id = ${f.users.A}::uuid`;
    const lastDay = await h.owner.kpiDailyFact.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: f.users.A, date: new Date(`${FIX.to}T00:00:00Z`), edition: 'CLOSED' },
    });
    const page = await h
      .http()
      .get(`/api/v1/admin/planning/weeks/summary?periodId=${f.periods.week}&userId=${f.users.A}`)
      .set(admin);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const figures = await h
      .http()
      .post('/api/v1/kpis/values')
      .set(admin)
      .send({
        period: { periodId: f.periods.week },
        codes: ['planned_visits', 'completed_visits', 'visit_adherence_pct'],
        subject: subjectOf(f, 'A'),
      });
    expect(figures.status, JSON.stringify(figures.body)).toBe(200);
    const kpi = Object.fromEntries(
      (figures.body.data.items as { code: string; value: string | null }[]).map((x) => [x.code, x.value]),
    );
    return {
      stored: stored[0]!,
      lastDay: { planned: Number(lastDay.plannedVisits), toDate: Number(lastDay.plannedToDate) },
      page: page.body.data.employees[0] as { planned: number; plannedToDate: number; adherencePct: number | null },
      kpi,
    };
  };

  it('closed by hand during the last day, by the job after midnight and by the job in New York: all the same', async () => {
    const out: Record<string, Awaited<ReturnType<typeof read>>> = {};
    for (const c of CASES) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(c.now));
      try {
        const { f } = fx[c.code]!;
        const admin = (await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD)).headers;
        await close(c, admin);
        out[c.code] = await read(c, admin);
      } finally {
        vi.useRealTimers();
      }
    }
    for (const c of CASES) {
      const o = out[c.code]!;
      // the last day's unfinished visits are due: planned to date = planned, in the frozen day and in the week
      expect(o.lastDay.planned, c.code).toBeGreaterThanOrEqual(2);
      expect(o.lastDay.toDate, c.code).toBe(o.lastDay.planned);
      expect(o.stored.planned_to_date, c.code).toBe(o.stored.planned);
      // the page of the closure and the figures of the reports say what is stored
      expect(o.page.planned, c.code).toBe(o.stored.planned);
      expect(o.page.plannedToDate, c.code).toBe(o.stored.planned_to_date);
      expect(Number(o.kpi.planned_visits), c.code).toBe(o.stored.planned);
      expect(o.page.adherencePct, c.code).toBe(o.stored.adherence === null ? null : Number(o.stored.adherence));
      expect(Number(o.kpi.visit_adherence_pct).toFixed(2), c.code).toBe(Number(o.stored.adherence).toFixed(2));
    }
    // the same data closed three ways gives the same figures
    const shape = (o: (typeof out)[string]) => ({ ...o.stored, lastDay: o.lastDay, kpi: o.kpi });
    expect(shape(out.KL1!)).toEqual(shape(out.KL2!));
    expect(shape(out.KL3!)).toEqual(shape(out.KL2!));
  }, 300_000);
});
