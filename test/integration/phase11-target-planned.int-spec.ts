import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { TargetsService } from '../../src/planning/targets.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixTargets, FIX } from '../fixtures/kpi-fix.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';

type Item = { typeCode: string; planned: number | null; plannedReason?: string };
type Commits = Map<string, number | 'NO_BASE'>;

/**
 * P11-B98: the planned side of a target. A type whose KPI has a planned side of its own (VISIT: planned visits) reads it
 * for the period itself; any other type reads the monthly commitments only for a period that covers each month it
 * touches whole (a month, a quarter). A week (inside a month or across a month end) never takes a whole month's
 * commitment: planned is empty with the reason NO_BASE.
 */
describeDb('Phase 11 B4b — planned of a target: whole months only, a planned KPI of its own first', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  let types: Awaited<ReturnType<typeof addFixTargets>>;
  let north: string;
  let jan: string;

  const tx = <T>(fn: Parameters<PrismaService['withTenant']>[1]) =>
    h.app.get(PrismaService).withTenant(o.tenantId, fn) as Promise<T>;
  const facts = () =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks'] });
  const route = async (periodId: string, kind: 'WEEK' | 'MONTH') => {
    const r = await h
      .http()
      .get(`/api/v1/admin/targets/achievement?periodId=${periodId}&periodKind=${kind}&nodeId=${north}`)
      .set(admin.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.items as Item[];
  };
  /** the commitments of north for a period from..to (the reader the API and the snapshot job share) */
  const commits = async (from: string, to: string): Promise<Record<string, number | 'NO_BASE'>> => {
    const svc = h.app.get(TargetsService);
    const read = Reflect.get(svc, 'commitsMany') as (
      t: unknown,
      ids: string[],
      p: { startDate: Date; endDate: Date },
    ) => Promise<Map<string, Commits>>;
    const m = await tx<Map<string, Commits>>((t) => read.call(svc, t, [north], { startDate: D(from), endDate: D(to) }));
    return Object.fromEntries(m.get(north) ?? new Map<string, number | 'NO_BASE'>());
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KTP');
    types = await addFixTargets(h, o.f);
    north = o.f.nodes.north;
    admin = await o.start();
    const night = { rolloverDay: D(FIX.today) };
    await h.owner.kpiFactState.upsert({
      where: { tenantId: o.tenantId },
      create: { tenantId: o.tenantId, ...night },
      update: night,
    });
    // monthly plans of north: December, January, February, each with its commitments
    const live = await h.owner.plan.findFirstOrThrow({ where: { tenantId: o.tenantId, kind: 'WEEK' } });
    const month = async (start: string, end: string, items: [metric: string, value: number][]) => {
      const p =
        (await h.owner.planningPeriod.findFirst({
          where: { tenantId: o.tenantId, kind: 'MONTH', startDate: D(start) },
        })) ??
        (await h.owner.planningPeriod.create({
          data: { tenantId: o.tenantId, kind: 'MONTH', startDate: D(start), endDate: D(end) },
        }));
      const plan = await h.owner.plan.create({
        data: {
          tenantId: o.tenantId,
          periodId: p.id,
          kind: 'MONTH',
          nodeId: north,
          ownerUserId: live.ownerUserId,
          status: live.status,
          workflowVersion: live.workflowVersion,
        },
      });
      for (const [metricCode, value] of items)
        await h.owner.planItem.create({
          data: { tenantId: o.tenantId, planId: plan.id, itemType: 'COMMITMENT', metricCode, value },
        });
      return p.id;
    };
    await month('2026-12-01', '2026-12-31', [[types.sales, 3000]]);
    jan = await month('2027-01-01', '2027-01-31', [
      [types.sales, 4000],
      [types.visits, 40],
    ]);
    await month('2027-02-01', '2027-02-28', [[types.sales, 5000]]);
    await facts();
  }, 240_000);
  afterAll(async () => {
    await h?.close();
  });

  it('the commitments: a week inside a month or across a month end has no base; a month and a quarter add up', async () => {
    // a week inside January
    expect(await commits('2027-01-04', '2027-01-10')).toEqual({ [types.sales]: 'NO_BASE', [types.visits]: 'NO_BASE' });
    // a week across the end of December
    expect(await commits('2026-12-28', '2027-01-03')).toEqual({ [types.sales]: 'NO_BASE', [types.visits]: 'NO_BASE' });
    // the month itself
    expect(await commits('2027-01-01', '2027-01-31')).toEqual({ [types.sales]: 4000, [types.visits]: 40 });
    // a quarter: December + January + February, each whole
    expect(await commits('2026-12-01', '2027-02-28')).toEqual({ [types.sales]: 12000, [types.visits]: 40 });
  });

  it('a weekly target: VISIT plans the visits of the week, SALES has no planned (NO_BASE), never a month', async () => {
    const items = await route(o.f.periods.week, 'WEEK');
    const sales = items.find((i) => i.typeCode === types.sales)!;
    expect([sales.planned, sales.plannedReason]).toEqual([null, 'NO_BASE']);
    // VISIT: its KPI plans visits of its own (plannedSource) — the planned visits of north in the week
    const planned = await o.values(admin, { codes: ['planned_visits'], subject: { kind: 'NODE', id: north } });
    const visits = items.find((i) => i.typeCode === types.visits)!;
    expect(visits.plannedReason).toBeUndefined();
    expect(visits.planned).toBe(Number(planned.items[0]!.value));
    expect(visits.planned).not.toBe(40);
  });

  it('a monthly target takes the commitments of its month', async () => {
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: o.tenantId, key: 'target', isPublished: true },
    });
    await h.owner.target.create({
      data: {
        tenantId: o.tenantId,
        periodId: jan,
        nodeId: north,
        typeCode: types.sales,
        value: 5000,
        status: 'PUBLISHED',
        publishedAt: D('2026-12-31'),
        workflowVersion: w.version,
      },
    });
    const sales = (await route(jan, 'MONTH')).find((i) => i.typeCode === types.sales)!;
    expect([sales.planned, sales.plannedReason]).toEqual([4000, undefined]);
  });

  it('a rejected or cancelled plan and a cancelled item are no commitment; draft, submitted, completed are (P11-C81)', async () => {
    const live = await h.owner.plan.findFirstOrThrow({ where: { tenantId: o.tenantId, periodId: jan, kind: 'MONTH' } });
    const plan = async (status: string, value: number, state = 'PLANNED') => {
      const p = await h.owner.plan.create({
        data: {
          tenantId: o.tenantId,
          periodId: jan,
          kind: 'MONTH',
          nodeId: north,
          ownerUserId: live.ownerUserId,
          status,
          workflowVersion: live.workflowVersion,
        },
      });
      await h.owner.planItem.create({
        data: { tenantId: o.tenantId, planId: p.id, itemType: 'COMMITMENT', metricCode: types.sales, value, state },
      });
    };
    // categories of the plan workflow (seed): REJECTED and CANCELLED are CANCELLED; the codes are never asked
    await plan('REJECTED', 1000);
    await plan('CANCELLED', 700);
    await plan('DRAFT', 300);
    await plan('SUBMITTED', 20);
    await plan('COMPLETED', 5);
    await plan(live.status, 200, 'CANCELLED');
    expect(await commits('2027-01-01', '2027-01-31')).toEqual({ [types.sales]: 4325, [types.visits]: 40 });
    const sales = (await route(jan, 'MONTH')).find((i) => i.typeCode === types.sales)!;
    expect(sales.planned).toBe(4325);
  });
});
