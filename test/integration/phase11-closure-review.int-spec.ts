import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { vi } from 'vitest';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { buildKpiFix, FIX, type KpiFix } from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

/**
 * Review of P11-B198 (a24b): a week closed by hand on its last day (Sunday 13:30 in India). The coverage of the week
 * keeps its inputs only once the week is over, so a customer made and visited later that day still counts (M2); the
 * preview right before the closure shows what the closure freezes; the live row of the last day gets its plan and visit
 * measures by the real day, without marks; a failure there does not stop the closure.
 */
const NOW = '2027-01-10T08:00:00.000Z';
const last = new Date(`${FIX.to}T00:00:00Z`);

describeDb('Phase 11 — review of the closure on the last day (P11-B198)', () => {
  let h: Harness;
  const fx: Record<string, KpiFix> = {};

  beforeAll(async () => {
    h = await createHarness();
    for (const code of ['KR1', 'KR2']) {
      const f = await buildKpiFix(
        h,
        code,
        (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
        async (s, _m, p, body) =>
          h
            .http()
            .post(`/api/v1${p}`)
            .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
            .send(body),
      );
      await h.owner.tenant.update({ where: { id: f.tenantId }, data: { timezone: 'Asia/Kolkata' } });
      // two visits of A on the last day of the week that nobody went to yet
      const seed = await h.owner.$queryRaw<{ plan_id: string; customer_id: string }[]>`
        SELECT i.plan_id::text, i.customer_id::text FROM plan_items i JOIN plans p ON p.id = i.plan_id
         WHERE i.tenant_id = ${f.tenantId}::uuid AND i.user_id = ${f.users.A}::uuid AND i.item_type = 'VISIT'
           AND p.kind = 'WEEK' AND p.period_id = ${f.periods.week}::uuid AND i.deleted_at IS NULL
           AND i.customer_id IS NOT NULL
         ORDER BY i.date, i.id LIMIT 2`;
      for (const [n, x] of seed.entries())
        await h.owner.planItem.create({
          data: {
            tenantId: f.tenantId,
            planId: x.plan_id,
            itemType: 'VISIT',
            userId: f.users.A,
            customerId: x.customer_id,
            date: last,
            sequence: 90 + n,
            state: 'PLANNED',
          },
        });
      fx[code] = f;
    }
  }, 600_000);
  afterAll(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await h?.close();
  });

  const at = async <T>(iso: string, fn: () => Promise<T>) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
    try {
      return await fn();
    } finally {
      vi.useRealTimers();
    }
  };
  const page = async (f: KpiFix, admin: Record<string, string>) => {
    const p = await h
      .http()
      .get(`/api/v1/admin/planning/weeks/summary?periodId=${f.periods.week}&userId=${f.users.A}`)
      .set(admin);
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    return p.body.data.employees[0] as { planned: number; plannedToDate: number; adherencePct: number | null };
  };
  const close = async (f: KpiFix, admin: Record<string, string>) => {
    const r = await h
      .http()
      .post('/api/v1/admin/planning/weeks/close')
      .set({ ...admin, 'Idempotency-Key': randomUUID() })
      .send({ periodId: f.periods.week });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  const cover = async (f: KpiFix) =>
    (
      await h.owner.$queryRaw<{ due: number; visited: number }[]>`
        SELECT COALESCE(sum(coverage_due), 0)::int AS due, COALESCE(sum(coverage_visited), 0)::int AS visited
          FROM kpi_period_facts WHERE tenant_id = ${f.tenantId}::uuid AND user_id = ${f.users.A}::uuid
           AND period_id = ${f.periods.week}::uuid AND edition = 'LIVE'`
    )[0]!;
  const liveLastDay = (f: KpiFix) =>
    h.owner.kpiDailyFact.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: f.users.A, date: last, edition: 'LIVE' },
    });

  it('closed by hand on the last day: preview = closure; coverage still open; the live last day by the real day', async () => {
    const f = fx.KR1!;
    const t = f.tenantId;
    const o = h.owner;
    const { preview, closed, kept, marks, live, closedRow } = await at(NOW, async () => {
      const admin = (await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD)).headers;
      const preview = await page(f, admin);
      await close(f, admin);
      return {
        preview,
        closed: await page(f, admin),
        kept: await o.kpiPeriodKept.count({ where: { tenantId: t, periodId: f.periods.week } }),
        marks: await o.kpiDirtyMark.count({ where: { tenantId: t, date: last, reason: 'closure' } }),
        live: await liveLastDay(f),
        closedRow: await o.kpiDailyFact.findFirstOrThrow({
          where: { tenantId: t, userId: f.users.A, date: last, edition: 'CLOSED' },
        }),
      };
    });
    // the preview right before shows what the closure froze (before: fewer due, the last day as a running day)
    expect([preview.planned, preview.plannedToDate]).toEqual([closed.planned, closed.plannedToDate]);
    expect(closed.plannedToDate).toBe(closed.planned);
    // M2: the coverage inputs of the week are not kept for good while its last day runs
    expect(kept).toBe(0);
    // the live last day: the plan and visit measures by the real day, without marks
    expect(marks).toBe(0);
    expect(Number(closedRow.plannedToDate)).toBe(Number(closedRow.plannedVisits));
    expect(Number(live.plannedToDate)).toBeLessThanOrEqual(Number(live.plannedVisits));
    const row = await o.weekClosure.findFirstOrThrow({ where: { periodId: f.periods.week } });
    expect(Object.keys((row.totals as { timings: Record<string, number> }).timings)).toContain('lastDay');

    // Sunday 16:30: a new customer of A, visited at once; the job of 16:40 counts it in the week's coverage
    const before = await cover(f);
    const nc = await o.customer.create({
      data: {
        id: randomUUID(),
        tenantId: t,
        name: 'Late one',
        assignedUserId: f.users.A,
        visitEveryDays: 7,
        createdAt: new Date('2027-01-10T11:00:00Z'),
      },
    });
    const done = await o.visit.findFirstOrThrow({
      where: { tenantId: t, userId: f.users.A, completedAt: { not: null } },
    });
    await o.visit.create({
      data: {
        id: randomUUID(),
        tenantId: t,
        customerId: nc.id,
        userId: f.users.A,
        plannedDate: last,
        status: done.status,
        workflowVersion: done.workflowVersion,
        completedAt: new Date('2027-01-10T11:05:00Z'),
        productive: true,
      },
    });
    const prisma = h.app.get(PrismaService);
    await at('2027-01-10T11:10:00.000Z', async () => {
      await o.$executeRaw`DELETE FROM kpi_dirty_marks WHERE tenant_id = ${t}::uuid AND date <> ${last}`;
      await o.$executeRaw`DELETE FROM kpi_range_marks WHERE tenant_id = ${t}::uuid`;
      await h.app.get(FactsService).refresh(t, [f.users.A], FIX.to);
      await h.app
        .get(PeriodFactsService)
        .run(((fn: never) => prisma.withTenant(t, fn)) as never, t, FIX.to, new Date(), () => {});
    });
    const after = await cover(f);
    // before the repair the inputs were kept at the closure: 5/6 stayed, the new customer was missing
    expect([after.due, after.visited]).toEqual([before.due + 1, before.visited + 1]);
  }, 300_000);

  it('the live last day that cannot be written does not stop the closure: it is left to the facts job', async () => {
    const f = fx.KR2!;
    const facts = h.app.get(FactsService);
    const original = facts.writeSources.bind(facts);
    // only the write of the last day alone fails (the week's facts of step 2 go through the same function)
    const warned: string[] = [];
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation((m: unknown) => {
      warned.push(String(m));
    });
    let failed = 0;
    const spy = vi.spyOn(facts, 'writeSources').mockImplementation(async (tx, c, pairs) => {
      if (pairs.days.length && pairs.days.every((d) => d === FIX.to)) {
        failed++;
        await tx.$executeRawUnsafe('SELECT 1/0');
      }
      return original(tx, c, pairs);
    });
    try {
      await at(NOW, async () => {
        const admin = (await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD)).headers;
        await close(f, admin);
      });
    } finally {
      spy.mockRestore();
    }
    expect(await h.owner.weekClosure.count({ where: { periodId: f.periods.week, status: 'DONE' } })).toBe(1);
    expect(failed).toBe(1);
    // the log names the code of the database error, never its message (G3)
    const line = warned.find((m) => m.includes('left to the facts job'));
    warn.mockRestore();
    expect(line).toContain('22012');
    expect(line).not.toContain('division by zero');
    // the facts job calculates that day later: its marks are set aside, step 7 left them
    expect(
      await h.owner.kpiDirtyMark.count({ where: { tenantId: f.tenantId, date: last, reason: 'failed:closure' } }),
    ).toBeGreaterThan(0);
  }, 300_000);
});
