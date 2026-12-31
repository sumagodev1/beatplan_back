import { addDays, todayIn } from '../../src/common/dates.js';
import { periodBounds } from '../../src/planning/period-math.js';
import { DEMO, seedDemo } from '../../prisma/seed-demo.js';
import { demoDay, INSIGHTS_DEMO_WEEKS } from '../../prisma/seed-demo-insights.js';
import { createHarness, describeDb, type Harness } from '../support/harness.js';

/**
 * Phase 11 B10 demo data (`prisma/seed-demo-insights.ts`): four weeks of finished field days for Rahul and the
 * manager's team. Stable between two seeds (the guides take their pictures from it), the organization's own outcomes
 * and calendar, nothing open and nothing in the future, and Rahul's planning weeks are left to the planning demo.
 */
describeDb('Phase 11 B10 — DEMO insights history', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('the shape of a person-day comes from the slot and the date alone', () => {
    const outcomes = { productive: ['A', 'B'], other: ['C'] };
    const a = demoDay('field2', '2027-01-05', outcomes);
    expect(demoDay('field2', '2027-01-05', outcomes)).toEqual(a);
    expect(demoDay('field3', '2027-01-05', outcomes)).not.toEqual(a);
    expect(a.outcomes.length).toBeGreaterThanOrEqual(3);
    expect(a.outcomes.length).toBeLessThanOrEqual(6);
    for (const o of a.outcomes) expect(o.productive).toBe(o.code !== 'C');
    expect(a.checkInMin).toBeLessThan(a.checkOutMin);
    // an organization without non-productive outcomes still gets one of its own codes
    expect(
      demoDay('field2', '2027-01-05', { productive: ['A'], other: [] }).outcomes.every((o) => o.code === 'A'),
    ).toBe(true);
  });

  it('four weeks of past field days; a second seed changes nothing', async () => {
    await seedDemo(h.owner);
    const t = await h.owner.tenant.findFirstOrThrow({ where: { code: DEMO.orgCode } });
    const today = todayIn(t.timezone);
    const ws = (await h.owner.orgSettings.findFirst({ where: { tenantId: t.id } }))?.weekStart ?? 1;
    const week = periodBounds('WEEK', today, ws);
    const from = addDays(week.start, -7 * INSIGHTS_DEMO_WEEKS);
    const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
    const rahul = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.id, mobile: DEMO.mobile } });

    const snapshot = async () => {
      const visits = await h.owner.visit.findMany({
        where: { tenantId: t.id, plannedDate: { gte: D(from), lt: D(today) } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          userId: true,
          plannedDate: true,
          status: true,
          outcome: true,
          productive: true,
          checkInAt: true,
          completedAt: true,
          version: true,
        },
      });
      const days = await h.owner.attendanceDay.findMany({
        where: { tenantId: t.id, date: { gte: D(from), lt: D(today) } },
        orderBy: { id: 'asc' },
        select: { id: true, userId: true, date: true, checkInAt: true, checkOutAt: true, statusCode: true },
      });
      return { visits, days };
    };
    const first = await snapshot();
    await seedDemo(h.owner);
    expect(await snapshot()).toEqual(first);

    // the history: Rahul and the team, each on working days only, everything finished in the past
    const mine = first.visits.filter((v) => v.status === 'COMPLETED');
    const people = new Set(first.days.map((d) => d.userId));
    expect(people.size).toBeGreaterThanOrEqual(3);
    expect(first.days.length).toBeGreaterThanOrEqual(3 * 15);
    const now = Date.now();
    for (const d of first.days) {
      expect(d.checkInAt!.getTime()).toBeLessThan(now);
      if (d.checkOutAt) expect(d.checkOutAt.getTime()).toBeGreaterThan(d.checkInAt!.getTime());
    }
    expect(mine.length).toBeGreaterThanOrEqual(first.days.length * 3 - 10);
    // outcomes of the organization's list, productive by its metadata
    const outcomes = await h.owner.masterValue.findMany({
      where: { tenantId: t.id, list: { key: 'visit_outcome' } },
      select: { code: true, metadata: true },
    });
    const productive = new Map(
      outcomes.map((o) => [o.code, (o.metadata as { productive?: boolean } | null)?.productive === true]),
    );
    for (const v of mine.filter((x) => x.userId !== rahul.id || x.plannedDate < D(addDays(week.start, -7))))
      if (v.outcome) expect(v.productive).toBe(productive.get(v.outcome));
    expect(mine.some((v) => v.productive)).toBe(true);
    expect(mine.some((v) => !v.productive)).toBe(true);

    // Rahul's last and current week are the planning demo's: no seeded history there
    const seeded = await h.owner.attendanceDay.count({
      where: {
        tenantId: t.id,
        userId: rahul.id,
        date: { gte: D(addDays(week.start, -7)), lt: D(today) },
        checkOutAt: { not: null },
        createdBy: rahul.id,
      },
    });
    expect(seeded).toBe(0);

    // no seeded visit is open in the past (nothing for a job to carry forward)
    expect(
      await h.owner.visit.count({
        where: { tenantId: t.id, plannedDate: { gte: D(from), lt: D(addDays(week.start, -7)) }, status: 'PLANNED' },
      }),
    ).toBe(0);
  }, 300_000);
});
