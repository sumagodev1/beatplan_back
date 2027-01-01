import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { VisitEventsHub } from '../../src/sync/visit-events.js';
import { expected, FIX_CODES, FIX_SUBJECTS, type FixSubject, subjectOf } from '../fixtures/kpi-fix-expected.js';
import {
  addFixTargets,
  addKpiFixB3c,
  buildKpiFix,
  FIX,
  fixId,
  type KpiFix,
  productiveBy,
} from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

/**
 * KPI-FIX step 2b (PHASE11_CONTRACT §2.10 "2b. After the closure", §2.7): the week is closed with the real closure —
 * while marks are still open — then B's pending visit of Thursday arrives late from the phone and goes through the
 * visit transition (reconcileLateCompletion). Every expected number is typed from §2.10, never calculated here.
 * The answers are step "2b" of docs/generated/kpi-fix.json (`npm run kpi-fixture` writes it with step 1 and 2a).
 */
const FILE = path.resolve('docs/generated/kpi-fix.json');
const UPDATE = process.env.UPDATE_KPI_FIX === '1';

type Json = Record<string, unknown>;
type Value = { code: string; value: string | null; reason?: string; current?: string; changedSinceClosure?: true };
type Case = {
  name: string;
  as: string;
  method: 'GET' | 'POST';
  path: string;
  request: Json | null;
  status: number;
  response: Json;
};

/** The closed value of §2.10 2b: step 1, with carried forward = moved during the week + what the closure carried. */
const CLOSED_CARRIED: Record<FixSubject, string> = {
  A: '3.00', // 1 + 2
  B: '3.00', // 0 + 3
  C: '3.00', // 1 + 2
  north: '7.00', // 1 + 6
  south: '2.00', // 1 + 1
  root: '9.00', // 2 + 7
  org: '9.00',
};
const closed = (who: FixSubject) => ({ ...expected('1', who), carry_forward_count: CLOSED_CARRIED[who] });

/** `current` (and the mark) after the late visit of B, §2.10 2b table; pending is 0 live for everybody (§2.7). */
const LIVE_AFTER: Record<FixSubject, Record<string, string>> = {
  A: {},
  B: {
    completed_visits: '4.00',
    carry_forward_count: '2.00',
    visit_adherence_pct: '66.67',
    productive_visit_pct: '50.00',
  },
  C: {},
  north: {
    completed_visits: '15.00',
    carry_forward_count: '6.00',
    visit_adherence_pct: '68.42',
    productive_visit_pct: '60.00',
  },
  south: {},
  root: {
    completed_visits: '18.00',
    carry_forward_count: '8.00',
    visit_adherence_pct: '65.22',
    productive_visit_pct: '55.56',
  },
  org: {
    completed_visits: '18.00',
    carry_forward_count: '8.00',
    visit_adherence_pct: '65.22',
    productive_visit_pct: '55.56',
  },
};
/** KPIs without a closed value answer live, as in 2a (expense per visit and the score of B, North, Root). */
const LIVE_ONLY: Record<FixSubject, Record<string, string>> = {
  A: {},
  B: { expense_per_visit: '30.00', productivity_score: '65.83' },
  C: {},
  north: { expense_per_visit: '58.70', productivity_score: '67.55' },
  south: {},
  root: { expense_per_visit: '53.92', productivity_score: '64.05' },
  org: { expense_per_visit: '53.92', productivity_score: '64.05' },
};

describeDb('Phase 11 B4b — KPI-FIX step 2b: a real closure, then late data (§2.10, §2.7)', () => {
  let h: Harness;
  let f: KpiFix;
  let sales = '';
  let admin: Record<string, string> = {};
  const names = new Map<string, string>();
  const cases: Case[] = [];

  const facts = () =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
  const tx = <T>(fn: (t: Tx) => Promise<T>) => h.app.get(PrismaService).withTenant(f.tenantId, fn);
  const label = (k: string) => (/^t\d$/.test(k) ? k.toUpperCase() : k[0]!.toUpperCase() + k.slice(1));
  const fixed = <T>(x: T): T => {
    let text = JSON.stringify(x);
    for (const [real, id] of names) text = text.replaceAll(real, id);
    return JSON.parse(text, (k, v: unknown) => (k === 'asOf' || k === 'generatedAt' ? FIX.now : v)) as T;
  };
  const values = async (name: string, body: Json, record = true) => {
    const request = { period: { periodId: f.periods.week }, ...body };
    const r = await h.http().post('/api/v1/kpis/values').set(admin).send(request);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const response = r.body.data as Json;
    if (record)
      cases.push(fixed({ name, as: 'orgAdmin', method: 'POST', path: '/kpis/values', request, status: 200, response }));
    return response as { items: Value[]; period: { closed: boolean } };
  };
  const all = (who: FixSubject, name: string, record = true) =>
    values(`${name} ${label(who)}`, { codes: [...FIX_CODES], subject: subjectOf(f, who) }, record);
  const shown = (items: Value[]) => Object.fromEntries(items.map((x) => [x.code, x.value ?? x.reason]));
  const currents = (items: Value[]) =>
    Object.fromEntries(items.filter((x) => x.current !== undefined).map((x) => [x.code, x.current]));
  const marked = (items: Value[]) => items.filter((x) => x.changedSinceClosure).map((x) => x.code);
  const goal = async (who: FixSubject, targetType: string, name: string) => {
    const r = await values(`${name} target ${label(who)} ${targetType}`, {
      codes: ['target_achievement_pct', 'gap'],
      targetType,
      subject: subjectOf(f, who),
    });
    return Object.values(shown(r.items));
  };

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KFB',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, _m, p, body) =>
        h
          .http()
          .post(`/api/v1${p}`)
          .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
          .send(body),
    );
    await addKpiFixB3c(h, f);
    const { tenantId } = f;
    // only the nodes and people of the fixture (as kpi-fix-file)
    const mine = Object.values(f.nodes);
    await h.owner.nodeUserAssignment.deleteMany({ where: { tenantId, userId: { notIn: Object.values(f.users) } } });
    await h.owner.$executeRaw`DELETE FROM hierarchy_closure_history
      WHERE tenant_id = ${tenantId}::uuid AND descendant_id <> ALL(${mine}::uuid[])`;
    await h.owner.hierarchyNode.updateMany({
      where: { tenantId, id: { notIn: mine } },
      data: { deletedAt: new Date('2026-10-01T00:00:00Z') },
    });
    // … nor its people: they begin after the week (the closure writes the week of everybody who existed in it, and a
    // past working day without a record counts in Attendance %, §2.4)
    await h.owner.user.updateMany({
      where: { tenantId, id: { notIn: Object.values(f.users) } },
      data: { createdAt: new Date('2027-01-10T18:30:00Z') },
    });
    await h.owner.kpiDefinition.updateMany({ where: { tenantId, code: 'productivity_score' }, data: { active: true } });
    sales = (await addFixTargets(h, f)).sales;
    await facts();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    admin = (await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD)).headers;
    for (const [k, id] of Object.entries(f.nodes)) names.set(id, fixId('KPI-FIX', `node.${label(k)}`));
    for (const [k, id] of Object.entries(f.users)) names.set(id, fixId('KPI-FIX', `user.${k}`));
    names.set(f.periods.week, fixId('KPI-FIX', 'period.week'));
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('the closure copies the week before it carries work forward, also with open marks; CLOSED rows cannot change', async () => {
    // marks of every person-day of the week still open: the closure calculates from the sources, never from them
    await h.owner.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${f.tenantId}::uuid, u, d::date, 'visits'
        FROM unnest(${Object.values(f.users)}::uuid[]) u, generate_series(${FIX.from}::date, ${FIX.to}::date, '1 day') d`;
    // the open exceptions the app keeps for this work (the visit transition opens MISSED, the pending flag PENDING);
    // the fixture writes the item states only (step 1 does not need them), the closure carries by the exceptions
    const opened = await h.owner.$executeRaw`
      INSERT INTO exception_events (id, tenant_id, kind, user_id, customer_id, plan_item_id, date, source, status)
      SELECT gen_random_uuid(), i.tenant_id, i.state, i.user_id, i.customer_id, i.id, i.date, 'SYSTEM', 'OPEN'
        FROM plan_items i JOIN plans p ON p.id = i.plan_id
       WHERE i.tenant_id = ${f.tenantId}::uuid AND p.period_id = ${f.periods.week}::uuid AND i.deleted_at IS NULL
         AND i.item_type = 'VISIT' AND i.state IN ('MISSED', 'PENDING')
         AND NOT EXISTS (SELECT 1 FROM exception_events e WHERE e.plan_item_id = i.id)`;
    expect(opened).toBe(7); // A 1 + 1, B 2 + 1, C 1 + 1 (§2.10 2b)
    const closure = await tx((t) =>
      h.app.get(WeekClosureService).closeIn(t, f.tenantId, f.periods.week, null, FIX.today),
    );
    expect(closure.status).toBe('DONE');
    // 4 missed + 3 pending open items: carried by the closure; A's visit carried on Wednesday is not carried again
    const carried = await h.owner.carryForwardRecord.groupBy({
      by: ['originalUserId'],
      where: { tenantId: f.tenantId, originalPeriodId: f.periods.week, decision: 'CARRY_FORWARD', actorUserId: null },
      _count: true,
    });
    const by = Object.fromEntries(carried.map((c) => [c.originalUserId, c._count]));
    expect(by).toEqual({ [f.users.A]: 2, [f.users.B]: 3, [f.users.C]: 2 });
    const rows = await h.owner.kpiDailyFact.count({ where: { tenantId: f.tenantId, edition: 'CLOSED' } });
    expect(rows).toBeGreaterThan(0);
    await expect(
      h.owner.$executeRaw`UPDATE kpi_daily_facts SET completed_visits = 0
                           WHERE tenant_id = ${f.tenantId}::uuid AND edition = 'CLOSED'`,
    ).rejects.toThrow();
    await expect(
      h.owner.$executeRaw`DELETE FROM kpi_period_facts WHERE tenant_id = ${f.tenantId}::uuid AND edition = 'CLOSED'`,
    ).rejects.toThrow();
  }, 120_000);

  it('between closure and late visit: the closed values; live pending 0 is `current` without the mark', async () => {
    await facts();
    for (const who of FIX_SUBJECTS) {
      const r = await all(who, 'closed');
      expect(r.period.closed).toBe(true);
      expect(shown(r.items), who).toEqual(closed(who));
      // carried forward live = the closed value (the closure carried with decisions); only pending differs
      expect(currents(r.items), who).toEqual({ pending_visits: '0.00' });
      expect(marked(r.items), who).toEqual([]);
    }
  }, 120_000);

  it('the week summary of each person is the KPI of the same week', async () => {
    const rows = await h.owner.weekSummary.findMany({ where: { tenantId: f.tenantId, periodId: f.periods.week } });
    const of = (id: string) => {
      const s = rows.find((x) => x.userId === id)!;
      return [
        s.planned,
        s.completed,
        s.missed,
        s.pending,
        s.carriedForward,
        s.unplanned,
        Number(s.adherencePct),
        Number(s.productivePct),
        Number(s.coveragePct),
      ];
    };
    expect(of(f.users.A)).toEqual([9, 8, 2, 1, 3, 2, 66.67, 62.5, 71.43]);
    expect(of(f.users.B)).toEqual([6, 3, 2, 1, 3, 0, 50, 33.33, 50]);
    expect(of(f.users.C)).toEqual([8, 6, 1, 1, 3, 1, 62.5, 50, 80]);
  });

  it('node targets keep their closed actual (P11-C61): North sales, visits and new customers, South sales', async () => {
    const snaps = await h.owner.kpiSnapshot.findMany({
      where: { tenantId: f.tenantId, periodId: f.periods.week, subjectKind: 'NODE', frozen: true },
    });
    const row = (node: string, code: string) => {
      const s = snaps.find((x) => x.subjectId === node && x.kpiCode === code);
      return s && [s.actualValue, s.targetValue, s.achievementPct, s.gap].map((v) => (v == null ? null : Number(v)));
    };
    const { north, south } = f.nodes;
    expect(row(north, 'sales_value')).toEqual([3900.75, 6000, 65.01, 2099.25]);
    expect(row(north, 'completed_visits')).toEqual([14, 13, 107.69, -1]); // 14 ÷ 13 = 1.076923
    expect(row(north, 'new_customers')).toEqual([2, 1, 200, -1]); // live at closure: n1, n3 (n6 is South's)
    expect(row(south, 'sales_value')).toEqual([300, 0, null, -300]);
  });

  it("B's late visit: reconcileLateCompletion executes the carried item and cancels its follow-up", async () => {
    const item = f.items['B.thu.b2']!;
    const visitId = fixId(f.T.code, 'visit.B.thu.b2.late2b');
    await tx(async (t) => {
      await t.visit.create({
        data: {
          id: visitId,
          tenantId: f.tenantId,
          customerId: f.customers.b2!,
          userId: f.users.B,
          plannedDate: new Date('2027-01-07T00:00:00Z'),
          ...f.visitDone,
          completedAt: new Date('2027-01-11T03:00:00Z'),
          outcome: 'NO_ORDER',
          planItemId: item,
        },
      });
      await t.formSubmission.create({
        data: {
          tenantId: f.tenantId,
          formKey: 'visit_capture',
          formVersion: 1,
          entityKey: 'visit',
          recordId: visitId,
          data: { remarks: 'late' },
          submittedBy: f.users.B,
          operationId: randomUUID(),
        },
      });
      await t.planItem.update({ where: { id: item }, data: { visitId } });
    });
    const productive = await productiveBy(h, f.tenantId, visitId, 'NO_ORDER', true);
    await h.owner.visit.update({ where: { id: visitId }, data: { productive } });
    expect(productive).toBe(true);
    await tx((t) =>
      h.app.get(VisitEventsHub).transitioned(t, {
        tenantId: f.tenantId,
        actorUserId: f.users.B,
        visitId,
        userId: f.users.B,
        customerId: f.customers.b2!,
        plannedDate: '2027-01-07',
        from: 'IN_PROGRESS',
        to: f.visitDone.status,
        category: 'DONE',
        action: 'complete',
        missedReason: null,
        notes: null,
      }),
    );
    expect((await h.owner.planItem.findUniqueOrThrow({ where: { id: item } })).state).toBe('EXECUTED');
    const follow = await h.owner.planItem.findMany({ where: { tenantId: f.tenantId, originItemId: item } });
    expect(follow.map((x) => x.state)).toEqual(['CANCELLED']);
    await facts();
  }, 120_000);

  it('after the late visit: closed values stay, `current` and the mark where the live value differs', async () => {
    for (const who of FIX_SUBJECTS) {
      const r = await all(who, 'after late data');
      expect(shown(r.items), who).toEqual({ ...closed(who), ...LIVE_ONLY[who] });
      expect(currents(r.items), who).toEqual({ pending_visits: '0.00', ...LIVE_AFTER[who] });
      expect(marked(r.items).sort(), who).toEqual(Object.keys(LIVE_AFTER[who]).sort());
    }
    // the targets of the closed week keep the frozen actual (§2.10: B's visits 60.00 and gap 2)
    expect(await goal('B', 'VISIT', 'after late data')).toEqual(['60.00', '2.00']);
    expect(await goal('A', sales, 'after late data')).toEqual(['75.02', '799.25']);
    expect(await goal('north', sales, 'after late data')).toEqual(['65.01', '2099.25']);
  }, 120_000);

  it('the cancelled follow-up counts nowhere in the next week', async () => {
    const next = { from: '2027-01-11', to: '2027-01-17' };
    const r = await h
      .http()
      .post('/api/v1/kpis/values')
      .set(admin)
      .send({ codes: ['planned_visits'], subject: subjectOf(f, 'B'), period: next });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // B's next week holds what the closure carried: 2 missed + 1 pending, of which the late one is cancelled
    expect(shown((r.body.data as { items: Value[] }).items)).toEqual({ planned_visits: '2.00' });
  });

  it('step 2b of the file equals the answers', () => {
    const text = `${JSON.stringify(cases, null, 1)}\n`;
    const known = new Set(names.values());
    expect((text.match(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g) ?? []).filter((x) => !known.has(x))).toEqual([]);
    expect(text).not.toContain(f.T.code);
    expect(existsSync(FILE), 'run npm run kpi-fixture').toBe(true);
    const saved = JSON.parse(readFileSync(FILE, 'utf8')) as { steps: Record<string, unknown> };
    if (UPDATE) {
      saved.steps['2b'] = JSON.parse(text);
      writeFileSync(FILE, `${JSON.stringify(saved, null, 1)}\n`);
    }
    expect(saved.steps['2b']).toEqual(JSON.parse(text));
  });
});
