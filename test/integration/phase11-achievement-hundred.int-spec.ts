import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { achievementOf, achievementSql } from '../../src/planning/target-rules.js';
import { TargetsService } from '../../src/planning/targets.service.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixTargets, FIX } from '../fixtures/kpi-fix.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';

/**
 * P11-B210: a target that is not reached never shows 100, in every place that says an achievement: the tiles and
 * breakdowns, the route, RPT-23, the page of a target, the rows of the job and what a closed week keeps. KPI-FIX,
 * sales of person A (target 3 200) and of North, each one hundredth away from the target.
 */
describeDb('Phase 11 — an achievement of almost 100', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  let sales: string;
  let A: string;
  let north: string;
  let at = 0;

  const tx = <T>(fn: Parameters<PrismaService['withTenant']>[1]) =>
    h.app.get(PrismaService).withTenant(o.tenantId, fn) as Promise<T>;
  const ok = (r: { status: number; body: { data: unknown } }) => {
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as never;
  };
  const figure = async (subject: object) => {
    const r = await o.values(admin, { codes: ['target_achievement_pct'], targetType: sales, subject });
    return r.items[0]!;
  };
  /** The sales of A: one form of the week holds what is missing to `value` */
  const sell = async (value: number) => {
    await h.owner.formSubmission.create({
      data: {
        ...{ tenantId: o.tenantId, formKey: 'second_form', formVersion: 1, entityKey: 'visit' },
        ...{ recordId: o.f.visits['A.mon.c1']!, submittedBy: A, operationId: randomUUID() },
        data: { orderValue: Math.round((value - 2400.75) * 100) / 100 },
        createdAt: new Date(Date.parse('2027-01-04T11:00:00Z') + 60_000 * at++),
      },
    });
    await h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks'] });
    expect((await figure({ kind: 'USER', id: A })).numerator).toBe(value.toFixed(2));
  };
  /** The target of North is its sales and `more` */
  const aim = async (more: number) => {
    const actual = Number((await figure({ kind: 'NODE', id: north })).numerator);
    expect(actual).toBeGreaterThan(200);
    await h.owner.target.updateMany({
      where: { tenantId: o.tenantId, typeCode: sales, nodeId: north, status: 'PUBLISHED' },
      data: { value: (actual + more).toFixed(2) },
    });
  };
  const direction = async (to: 'UP' | 'DOWN') => {
    const set = Prisma.sql`definition = jsonb_set(definition, '{direction}', to_jsonb(${to}::text))`;
    const kpi = Prisma.sql`tenant_id = ${o.tenantId}::uuid AND code = 'sales_value'`;
    await h.owner.$executeRaw`UPDATE kpi_definitions SET ${set} WHERE ${kpi}`;
    await h.owner
      .$executeRaw`UPDATE kpi_versions SET ${set} WHERE kpi_id = (SELECT id FROM kpi_definitions WHERE ${kpi})`;
  };
  const snapshots = async () => {
    const rows = await h.owner.kpiSnapshot.findMany({
      where: {
        tenantId: o.tenantId,
        periodId: o.f.periods.week,
        kpiCode: 'sales_value',
        subjectId: { in: [A, north] },
      },
    });
    return Object.fromEntries(rows.map((r) => [r.subjectKind, Number(r.achievementPct)]));
  };
  /** What each place says about A and North */
  const said = async () => {
    const week = o.f.periods.week;
    const route = async (owner: string) => {
      const url = `/api/v1/admin/targets/achievement?periodId=${week}&periodKind=WEEK&${owner}`;
      const r: { items: { typeCode: string; achievementPct: number }[] } = ok(
        await h.http().get(url).set(admin.headers),
      );
      return r.items.find((i) => i.typeCode === sales)!.achievementPct;
    };
    const report: { rows: { key: string; cells: { achievement_pct: number | string } }[] } = ok(
      await h
        .http()
        .post('/api/v1/reports/RPT-23/run')
        .set(admin.headers)
        .send({ filters: { period: { from: FIX.from, to: FIX.to }, target_type: [sales] }, pageSize: 100 }),
    );
    const row = (key: string) => Number(report.rows.find((r) => r.key === key)!.cells.achievement_pct);
    const people = await o.parts(admin, {
      ...{ by: 'PEOPLE', codes: ['target_achievement_pct'], targetType: sales },
      subject: { kind: 'NODE', id: north },
    });
    return {
      user: [
        Number((await figure({ kind: 'USER', id: A })).value),
        await route(`userId=${A}`),
        row(`USER:${A}:${sales}`),
        Number(
          (people.rows as { key: { id: string }; values: { value: string }[] }[]).find((r) => r.key.id === A)!
            .values[0]!.value,
        ),
      ],
      node: [
        Number((await figure({ kind: 'NODE', id: north })).value),
        await route(`nodeId=${north}`),
        row(`NODE:${north}:${sales}`),
      ],
    };
  };
  const both = (pct: number) => ({ user: Array(4).fill(pct), node: Array(3).fill(pct) });

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KFH');
    sales = (await addFixTargets(h, o.f)).sales;
    A = o.f.users.A;
    north = o.f.nodes.north;
    admin = await o.start();
    const night = { rolloverDay: D(FIX.today) };
    await h.owner.kpiFactState.upsert({
      where: { tenantId: o.tenantId },
      create: { tenantId: o.tenantId, ...night },
      update: night,
    });
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('less is better: a hundredth above the target shows 100.01, at it and below it 100', async () => {
    await direction('DOWN');
    await sell(3200.01);
    await aim(-0.01);
    expect(await said()).toEqual(both(100.01));
    await tx((t) => h.app.get(TargetsService).recomputeIn(t, FIX.to));
    expect(await snapshots()).toMatchObject({ USER: 100.01, NODE: 100.01 });
    await direction('UP');
    expect(await said()).toEqual(both(100));
  });

  it('more is better: a hundredth short shows 99.99, for a draft too, and a closed week keeps it', async () => {
    await sell(3199.99);
    await aim(0.01);
    expect(await said()).toEqual(both(99.99));
    await tx((t) => h.app.get(TargetsService).recomputeIn(t, FIX.to));
    expect(await snapshots()).toMatchObject({ USER: 99.99, NODE: 99.99 });

    const t = await h.owner.target.findFirstOrThrow({
      where: { tenantId: o.tenantId, typeCode: sales, nodeId: north, status: 'PUBLISHED' },
    });
    const state = (status: string) => h.owner.target.update({ where: { id: t.id }, data: { status } });
    await state('DRAFT');
    const page: { achievement: object } = ok(await h.http().get(`/api/v1/admin/targets/${t.id}`).set(admin.headers));
    expect(page.achievement).toMatchObject({ gap: 0.01, achievementPct: 99.99 });
    await state('PUBLISHED');

    await tx((t) => h.app.get(WeekClosureService).closeIn(t, o.tenantId, o.f.periods.week, null, FIX.today));
    expect(await snapshots()).toMatchObject({ USER: 99.99, NODE: 99.99 });
    expect(await said()).toEqual(both(99.99));
  });

  it('a statement about many rows says the same as the function', async () => {
    const cases = [0, 1, 199.99, 200, 1669.61, 20_000.5].flatMap((target) =>
      [-5000, -1, -0.01, 0, 0.01, 0.02, 1, 7777.77].map((more) => [target, Math.round((target + more) * 100) / 100]),
    );
    for (const way of ['UP', 'DOWN'] as const) {
      const rows = await h.owner.$queryRaw<{ v: number | null }[]>`
        SELECT ${achievementSql(Prisma.sql`x.t`, Prisma.sql`x.a`, Prisma.sql`${way === 'DOWN'}::boolean`)}::float8 AS v
          FROM unnest(${cases.map((c) => String(c[0]))}::numeric[], ${cases.map((c) => String(c[1]))}::numeric[])
               WITH ORDINALITY AS x(t, a, i) ORDER BY x.i`;
      expect(rows.map((r) => r.v)).toEqual(cases.map(([t, a]) => achievementOf(t!, a!, way).achievementPct));
    }
  });
});
