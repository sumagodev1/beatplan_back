import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { restructureHistory } from '../../src/hierarchy/hierarchy-sql.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { expected, FIX_CODES, subjectOf } from '../fixtures/kpi-fix-expected.js';
import { addFixViewer, addKpiFixB3c, buildKpiFix, FIX, FIX_MANAGER_KEYS, type KpiFix } from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

type Value = {
  code: string;
  value: string | null;
  reason?: string;
  current?: string;
  changedSinceClosure?: true;
  closedValueAvailable?: false;
};
type Row = { key: { kind: string; id: string; name: string }; values: Value[] };
type Parts = { rows: Row[]; totals: Value[]; hiddenPeople?: true };

/** The closed value of A, B and C in KPI-FIX step 2b: step 1, carried forward = moved in the week + what the closure carried (3 each). */
const closed = (who: 'A' | 'B' | 'C'): Record<string, string> => ({
  ...expected('1', who),
  carry_forward_count: '3.00',
});

/**
 * B4b (PHASE11_CONTRACT §2.7, §2.4, §2.9 "leave out UNPLANNED_REJECTED"): the closure counts visits by the state category
 * of each visit's own workflow version and never a rejected unplanned visit; a node figure of a closed week goes by the
 * path the closure stored, never by a structure corrected backwards later, and the scope is that of today.
 *
 * KPI-FIX closed with the real closure; then South is put below North from a day before the week (the case of the
 * test of a9228f67: North's closed planned, completed, adherence and coverage changed, Root's row South was gone).
 */
describeDb('Phase 11 B4b — closed weeks: visits of their own version, the stored structure (§2.7)', () => {
  let h: Harness;
  let f: KpiFix;
  let admin: Record<string, string> = {};
  const kept: Record<string, Record<string, string | undefined>> = {};
  /** KPIs that a closed week answers from its closed facts (`frozenAtClosure`); the others are live with today's structure */
  let frozen = new Set<string>();
  /** before the move: the live KPIs of North */
  let liveBefore: Record<string, string | undefined> = {};

  const tx = <T>(fn: (t: Tx) => Promise<T>) => h.app.get(PrismaService).withTenant(f.tenantId, fn);
  const facts = () =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
  const ask = async <T>(as: Record<string, string>, route: 'values' | 'breakdown', body: object, status = 200) => {
    const r = await h
      .http()
      .post(`/api/v1/kpis/${route}`)
      .set(as)
      .send({ period: { periodId: f.periods.week }, ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(status);
    return r.body.data as T;
  };
  const values = async (who: string, as = admin) =>
    (await ask<{ items: Value[] }>(as, 'values', { codes: [...FIX_CODES], subject: subjectOf(f, who) })).items;
  const shown = (items: Value[]) => Object.fromEntries(items.map((x) => [x.code, x.value ?? x.reason]));
  /** Only the KPIs of a closed week that keep the structure of the closure */
  const closedOnly = (items: Value[]) =>
    Object.fromEntries(Object.entries(shown(items)).filter(([c]) => frozen.has(c)));
  const liveOnly = (items: Value[]) => Object.fromEntries(Object.entries(shown(items)).filter(([c]) => !frozen.has(c)));
  const one = (items: Value[], code: string) => items.find((x) => x.code === code)!;
  /** Does the report say that the structure was corrected after the closure (P11-C86)? */
  const corrected = async (
    node: string | null,
    code = 'RPT-05',
    period: object = { periodId: f.periods.week },
    as = admin,
  ) => {
    const r = await h
      .http()
      .post(`/api/v1/reports/${code}/run`)
      .set(as)
      .send({ filters: { period, ...(node ? { nodeId: f.nodes[node as 'root'] ?? node } : {}) } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.structureChangedSinceClosure as true | undefined;
  };
  /** RPT-08 of a node: planned, completed and adherence of each person and in total, as the closed week has them */
  const report = async (node: string, period: object = { periodId: f.periods.week }, week = '') => {
    const r = await h
      .http()
      .post('/api/v1/reports/RPT-08/run')
      .set(admin)
      .send({ pageSize: 100, columns: ['person', ...PLANNED], filters: { period, nodeId: f.nodes[node as 'root'] } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { rows, totals } = r.body.data as {
      rows: { key: string; cells: Record<string, string | { name: string }>; changedSinceClosure?: true }[];
      totals: { cells: Record<string, string>; changedSinceClosure?: true };
    };
    const line = (x: { cells: object }) => PLANNED.map((c) => (x.cells as Record<string, string | null>)[c] ?? null);
    return {
      rows: rows
        .filter((x) => x.cells.planned !== '0' && x.key.endsWith(week))
        .map((x) => [(x.cells.person as { name: string }).name, ...line(x)].join(' | '))
        .sort(),
      totals: line(totals),
      changed: totals.changedSinceClosure === true,
    };
  };
  /** The fields of forms of a closed day, all 0: a closed row without them says "not known" for the whole node (§2.2) */
  const noFields = async () => {
    const { dyn } = await h.owner.kpiDailyFact.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: f.users.A, edition: 'CLOSED' },
    });
    return Object.fromEntries(Object.keys(dyn as object).map((k) => [k, 0]));
  };
  /** `node` below `parent` from `from` on, as a back-dated restructure writes it (§2.8, restructure.service). */
  const below = (node: string, parent: string, from: string) =>
    tx(async (t) => {
      await t.$executeRaw`UPDATE hierarchy_nodes SET parent_id = ${parent}::uuid, version = version + 1
                           WHERE id = ${node}::uuid`;
      await restructureHistory(t, f.tenantId, 'ORG_REPORTING', [node], from, { today: FIX.today });
    });

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KCP',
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
    // only the nodes and people of the fixture (as kpi-fix-2b)
    const mine = Object.values(f.nodes);
    await h.owner.nodeUserAssignment.deleteMany({ where: { tenantId, userId: { notIn: Object.values(f.users) } } });
    await h.owner.$executeRaw`DELETE FROM hierarchy_closure_history
      WHERE tenant_id = ${tenantId}::uuid AND descendant_id <> ALL(${mine}::uuid[])`;
    await h.owner.hierarchyNode.updateMany({
      where: { tenantId, id: { notIn: mine } },
      data: { deletedAt: new Date('2026-10-01T00:00:00Z') },
    });
    await h.owner.user.updateMany({
      where: { tenantId, id: { notIn: Object.values(f.users) } },
      data: { createdAt: new Date('2027-01-10T18:30:00Z') },
    });
    await h.owner.kpiDefinition.updateMany({ where: { tenantId, code: 'productivity_score' }, data: { active: true } });

    // a newer visit workflow whose DONE state has another code: the visits of the week keep their own version and code
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'visit', isPublished: true },
      orderBy: { version: 'desc' },
    });
    const done = (wf.definition as { states: { code: string; category: string }[] }).states.find(
      (s) => s.category === 'DONE',
    )!.code;
    const renamed = JSON.parse(JSON.stringify(wf.definition).replaceAll(`"${done}"`, `"${done}_V2"`)) as object;
    await h.owner.$transaction([
      h.owner.workflowDefinition.updateMany({
        where: { tenantId, key: 'visit', isPublished: true },
        data: { isPublished: false },
      }),
      h.owner.workflowDefinition.create({
        data: {
          tenantId,
          key: 'visit',
          version: wf.version + 1,
          isPublished: true,
          definition: renamed as never,
          labels: wf.labels as never,
        },
      }),
    ]);
    // the rejected unplanned visit of A (c9, outcome ORDER) is also marked productive: still never counted
    await h.owner.visit.updateMany({
      where: { tenantId, flags: { has: 'UNPLANNED_REJECTED' } },
      data: { productive: true },
    });
    await facts();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    admin = (await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD)).headers;
    const defs = await h.http().get('/api/v1/admin/kpi-definitions').set(admin);
    expect(defs.status, JSON.stringify(defs.body)).toBe(200);
    frozen = new Set(
      (defs.body.data as { code: string; frozenAtClosure: boolean }[])
        .filter((k) => k.frozenAtClosure)
        .map((k) => k.code),
    );
    expect([...frozen]).toEqual(expect.arrayContaining(CODES));
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const PLANNED = ['planned', 'done', 'adherence'];
  const listed: Record<string, Awaited<ReturnType<typeof report>>> = {};
  const CODES = ['planned_visits', 'completed_visits', 'visit_adherence_pct', 'coverage_pct'];
  const NODES = ['north', 'south', 'root'] as const;

  it('the closure: visits by their own workflow version, never a rejected unplanned one, in every number', async () => {
    const version = (
      await h.owner.workflowDefinition.findFirstOrThrow({
        where: { tenantId: f.tenantId, key: 'visit', isPublished: true },
      })
    ).version;
    const visits = await h.owner.visit.findMany({ where: { tenantId: f.tenantId }, select: { workflowVersion: true } });
    // every visit of the fixture is of an older version, whose DONE code the newest version no longer has
    expect(visits.length).toBeGreaterThan(0);
    expect(visits.every((v) => v.workflowVersion < version)).toBe(true);
    await h.owner.$executeRaw`
      INSERT INTO exception_events (id, tenant_id, kind, user_id, customer_id, plan_item_id, date, source, status)
      SELECT gen_random_uuid(), i.tenant_id, i.state, i.user_id, i.customer_id, i.id, i.date, 'SYSTEM', 'OPEN'
        FROM plan_items i JOIN plans p ON p.id = i.plan_id
       WHERE i.tenant_id = ${f.tenantId}::uuid AND p.period_id = ${f.periods.week}::uuid AND i.deleted_at IS NULL
         AND i.item_type = 'VISIT' AND i.state IN ('MISSED', 'PENDING')
         AND NOT EXISTS (SELECT 1 FROM exception_events e WHERE e.plan_item_id = i.id)`;
    const closure = await tx((t) =>
      h.app.get(WeekClosureService).closeIn(t, f.tenantId, f.periods.week, null, FIX.today),
    );
    expect(closure.status).toBe('DONE');
    await facts();
    // completed, unplanned, productive, coverage and carried forward of each person: the numbers of §2.10 (2b)
    for (const who of ['A', 'B', 'C'] as const) expect(shown(await values(who)), who).toEqual(closed(who));
    // the summary of the week of each person has the same numbers (§2.9)
    for (const who of ['A', 'B', 'C'] as const) {
      const s = await h.owner.weekSummary.findFirstOrThrow({
        where: { tenantId: f.tenantId, periodId: f.periods.week, userId: f.users[who] },
      });
      const fix = closed(who);
      expect(
        [
          `${s.completed}.00`,
          `${s.unplanned}.00`,
          `${s.carriedForward}.00`,
          s.productivePct?.toFixed(2),
          s.coveragePct?.toFixed(2),
        ],
        who,
      ).toEqual([
        fix.completed_visits,
        fix.unplanned_visits,
        fix.carry_forward_count,
        fix.productive_visit_pct,
        fix.coverage_pct,
      ]);
    }
    for (const who of NODES) kept[who] = closedOnly(await values(who));
    liveBefore = liveOnly(await values('north'));
    expect(await corrected('north')).toBeUndefined();
    for (const who of NODES) {
      listed[who] = await report(who);
      expect([`${listed[who].totals[0]}.00`, listed[who].totals[2]], who).toEqual([
        kept[who]!.planned_visits,
        kept[who]!.visit_adherence_pct,
      ]);
    }
    expect(kept.north!.completed_visits).toBe(expected('1', 'north').completed_visits);
    expect(kept.south!.completed_visits).toBe(expected('1', 'south').completed_visits);
    const a = await h.owner.kpiDailyFact.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: f.users.A, edition: 'CLOSED', date: new Date(`${FIX.from}T00:00:00Z`) },
    });
    expect(a.orgPath).toEqual([f.nodes.root, f.nodes.north]);
  }, 180_000);

  it('South put below North before the week: the closed values stay, the live value beside them changes', async () => {
    await below(f.nodes.south, f.nodes.north, '2027-01-03');
    await facts();
    for (const who of NODES) expect(closedOnly(await values(who)), who).toEqual(kept[who]);
    // the report of the week keeps them too, person by person, and says that North and South look different today
    for (const who of NODES) {
      const now = await report(who);
      expect([now.rows, now.totals], who).toEqual([listed[who]!.rows, listed[who]!.totals]);
    }
    expect((await report('north')).changed).toBe(true);
    // rows with live values beside them follow the corrected structure, and the answer says so: only for the node whose
    // people changed, only for the closed week, and not where the report keeps the structure
    expect(await corrected('north')).toBe(true);
    expect([await corrected('south'), await corrected('root'), await corrected(null)]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(await corrected('north', 'RPT-08')).toBeUndefined();
    expect(await corrected('north', 'RPT-05', { from: '2027-01-11', to: '2027-01-17' })).toBeUndefined();
    // in a longer period the rows of the closed week are the same; the next week has rows of its own (carried work)
    const longer = { from: FIX.from, to: '2027-01-17' };
    expect((await report('north', longer, `|${FIX.from}`)).rows).toEqual(listed.north!.rows);
    expect((await report('north', longer, '|2027-01-11')).rows.length).toBeGreaterThan(0);
    // The KPIs that are not frozen at the closure (`frozenAtClosure` false: attendance, tasks, approvals, GPS, expenses,
    // new customers and the score built on them) are always read live (§2.7), so with the structure of today: North's
    // now count South's people. These eight change because South's people had such values in the week; activities_done
    // stays, as South's people had no activity.
    const liveAfter = liveOnly(await values('north'));
    expect(Object.keys(liveAfter).sort()).toEqual(
      [
        'activities_done',
        'approval_turnaround',
        'attendance_pct',
        'distance_travelled',
        'expense_per_visit',
        'new_customers',
        'productivity_score',
        'task_completion_pct',
        'tracking_compliance_pct',
      ].sort(),
    );
    expect(
      Object.keys(liveAfter)
        .filter((c) => liveAfter[c] !== liveBefore[c])
        .sort(),
    ).toEqual(
      [
        'approval_turnaround',
        'attendance_pct',
        'distance_travelled',
        'expense_per_visit',
        'new_customers',
        'productivity_score',
        'task_completion_pct',
        'tracking_compliance_pct',
      ].sort(),
    );
    // North now holds South live
    expect(one(await values('north'), 'completed_visits')).toMatchObject({
      current: expected('1', 'root').completed_visits,
      changedSinceClosure: true,
    });
    // Root's rows: the child on the stored path, South among them although it is no child of Root any more
    const rows = await ask<Parts>(admin, 'breakdown', {
      by: 'CHILD_NODES',
      codes: CODES,
      subject: subjectOf(f, 'root'),
    });
    expect(rows.rows.map((r) => [r.key.name, ...r.values.map((v) => v.value)])).toEqual([
      ['North', ...CODES.map((c) => kept.north![c])],
      ['South', ...CODES.map((c) => kept.south![c])],
    ]);
    expect(rows.totals.map((v) => v.value)).toEqual(CODES.map((c) => kept.root![c]));
    // North's rows of the closed week: none, South was not below it then
    const north = await ask<Parts>(admin, 'breakdown', {
      by: 'CHILD_NODES',
      codes: CODES,
      subject: subjectOf(f, 'north'),
    });
    expect(north.rows.map((r) => [r.key.name, r.values[1]!.value])).toEqual([['South', '0.00']]);
    // the closure's own reading of whole nodes (cb0b204) gives the same
    const values2 = await tx((t) =>
      h.app.get(FiguresService).closedValues(
        t,
        f.tenantId,
        f.periods.week,
        'NODE',
        NODES.map((x) => f.nodes[x]),
        CODES,
        new Set(['visits', 'beat_planning', 'customers']),
      ),
    );
    for (const who of NODES)
      expect(
        CODES.map((c) => values2.get(`${f.nodes[who]}|${c}`)),
        who,
      ).toEqual(CODES.map((c) => kept[who]![c]));
  }, 180_000);

  it('a leader of Root with depth 1: the closed figure counts along the path, the list names nobody out of scope today', async () => {
    await addFixViewer(h, f, {
      name: 'Root lead',
      mobile: '9100000990',
      places: [['ORG_REPORTING', f.nodes.root]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: FIX_MANAGER_KEYS, depth: 1 }],
    });
    const as = (await webLogin(h, f.T.code, '9100000990', DEMO_PASSWORD)).headers;
    // C's days on South were at depth 1 on the stored path: in the closed figure; today South is at depth 2
    const [done] = (
      await ask<{ items: Value[] }>(as, 'values', { codes: ['completed_visits'], subject: subjectOf(f, 'root') })
    ).items;
    expect(done).toMatchObject({
      value: kept.root!.completed_visits,
      current: expected('1', 'north').completed_visits,
    });
    const people = await ask<Parts>(as, 'breakdown', {
      by: 'PEOPLE',
      codes: ['completed_visits'],
      subject: subjectOf(f, 'root'),
    });
    const ids = people.rows.map((r) => r.key.id);
    expect(ids).toEqual(expect.arrayContaining([f.users.A, f.users.B]));
    expect(ids).not.toContain(f.users.C);
    expect(people.hiddenPeople).toBe(true);
  }, 120_000);
  it('a zone level inserted back-dated over the closed week: rows and totals stay, the new zone has no closed value', async () => {
    const http = (path: string, body: object) =>
      h
        .http()
        .post(`/api/v1/admin/hierarchy${path}`)
        .set({ ...admin, 'Idempotency-Key': randomUUID() })
        .send(body);
    // the plan of the fixture allows its three levels only; a fourth one needs a larger plan
    await h.owner.tenant.update({ where: { id: f.tenantId }, data: { maxHierarchyLevels: 10 } });
    const levels = await h.http().get('/api/v1/admin/hierarchy/trees/ORG_REPORTING/levels').set(admin);
    expect(levels.status, JSON.stringify(levels.body)).toBe(200);
    const body = {
      operation: 'INSERT_MIDDLE_LEVEL',
      aboveLevelId: (levels.body.data as { id: string }[])[0]!.id,
      level: { key: 'ZONE', labels: { en: 'Zone', hi: 'Zone', mr: 'Zone' } },
      grouping: [{ newNode: { code: 'Z1', name: 'Zone 1' }, childNodeIds: [f.nodes.north] }],
      effectiveFrom: '2027-01-03',
      reason: 'zones',
    };
    const pv = await http('/trees/ORG_REPORTING/restructure/preview', body);
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    const res = await http('/trees/ORG_REPORTING/restructure/apply', {
      ...body,
      previewToken: pv.body.data.previewToken,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const zone = await h.owner.hierarchyNode.findFirstOrThrow({ where: { tenantId: f.tenantId, code: 'Z1' } });
    // the database clock wrote it; the clock of this server stands at the morning after the closure
    await h.owner.hierarchyNode.update({
      where: { id: zone.id },
      data: { createdAt: new Date('2027-01-11T05:00:00Z') },
    });
    await facts();
    for (const who of NODES) expect(closedOnly(await values(who)), who).toEqual(kept[who]);
    const rows = await ask<Parts>(admin, 'breakdown', {
      by: 'CHILD_NODES',
      codes: CODES,
      subject: subjectOf(f, 'root'),
    });
    expect(rows.rows.map((r) => r.key.name)).toEqual(['North', 'South', 'Zone 1']);
    expect(rows.rows.slice(0, 2).map((r) => r.values.map((v) => v.value))).toEqual([
      CODES.map((c) => kept.north![c]),
      CODES.map((c) => kept.south![c]),
    ]);
    expect(rows.totals.map((v) => v.value)).toEqual(CODES.map((c) => kept.root![c]));
    // the zone: the present value only, never a closed 0
    const z = rows.rows[2]!.values.find((v) => v.code === 'completed_visits')!;
    expect(z).toMatchObject({ value: expected('1', 'root').completed_visits, closedValueAvailable: false });
    const own = await ask<{ items: Value[] }>(admin, 'values', {
      codes: ['completed_visits'],
      subject: { kind: 'NODE', id: zone.id },
    });
    expect(own.items[0]).toMatchObject({ value: expected('1', 'root').completed_visits, closedValueAvailable: false });
  }, 180_000);

  it("a depth in a closed week: by the stored path or by the structure of the row's day, never a hint of what lies below (P11-C91)", async () => {
    // here South lies below North from 2027-01-03 (back-dated, after the closure), North below Zone 1
    const lead = async (name: string, mobile: string, at: string, depth?: number) => {
      await addFixViewer(h, f, {
        name,
        mobile,
        places: [['ORG_REPORTING', at]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: FIX_MANAGER_KEYS, ...(depth ? { depth } : {}) }],
      });
      return (await webLogin(h, f.T.code, mobile, DEMO_PASSWORD)).headers;
    };
    const north1 = await lead('North lead 1', '9100000991', f.nodes.north, 1);
    const north = await lead('North lead', '9100000992', f.nodes.north);
    const root1 = (await webLogin(h, f.T.code, '9100000990', DEMO_PASSWORD)).headers;
    const closedOf = async (who: string, as: Record<string, string>) => {
      const items = await values(who, as);
      return CODES.map((c) => one(items, c).value);
    };
    // the back-dated move: both managers of North see South's closed values; South is not on North's stored path, the
    // structure of its days puts it one step below North
    for (const as of [north1, north]) {
      expect(await closedOf('south', as)).toEqual(CODES.map((c) => kept.south![c]));
      expect(await closedOf('north', as)).toEqual(CODES.map((c) => kept.north![c]));
    }
    // an ordinary move of today changes nothing of the week: South back below Root from today (the fixture's today; the
    // database's own day is before the fixture's week, so the move is written from FIX.today as the service would)
    const southBefore = await values('south');
    await below(f.nodes.south, f.nodes.root, FIX.today);
    await facts();
    expect(await values('south')).toEqual(southBefore);
    for (const as of [north1, north]) {
      expect(await closedOf('north', as)).toEqual(CODES.map((c) => kept.north![c]));
      // what may be opened is today's rule: South is no longer theirs
      const r = await h
        .http()
        .post('/api/v1/kpis/values')
        .set(as)
        .send({ period: { periodId: f.periods.week }, codes: CODES, subject: subjectOf(f, 'south') });
      expect(r.status, JSON.stringify(r.body)).toBe(404);
    }
    // depth 1 never sees depth 2, and the answer is the same whether something lies there or not: a person whose closed
    // row lies two steps below Root on the stored path and by the structure of the day
    const askRoot = async (as: Record<string, string>) =>
      ask<{ items: Value[]; hiddenPeople?: true }>(as, 'values', { codes: CODES, subject: subjectOf(f, 'root') });
    const before = await askRoot(root1);
    const adminBefore = await askRoot(admin);
    const deep = await h.owner.user.create({
      data: {
        tenantId: f.tenantId,
        employeeCode: 'KFX-DEEP',
        name: 'Deep',
        mobile: '9100000993',
        status: 'ACTIVE',
        createdAt: new Date('2026-01-01T06:00:00Z'),
      },
    });
    await h.owner.kpiDailyFact.create({
      data: {
        tenantId: f.tenantId,
        userId: deep.id,
        date: new Date(`${FIX.from}T00:00:00Z`),
        edition: 'CLOSED',
        orgNodeId: f.nodes.south,
        orgPath: [f.nodes.root, f.nodes.north, f.nodes.south],
        completedVisits: 5,
        dyn: await noFields(),
      },
    });
    const after = await askRoot(root1);
    expect(after).toEqual(before);
    expect(after).not.toHaveProperty('hiddenPeople');
    expect(after.items.some((x) => 'hiddenPeople' in x)).toBe(false);
    // the person counts for whoever sees that far
    const adminAfter = await askRoot(admin);
    expect(one(adminAfter.items, 'completed_visits').value).toBe(
      (Number(one(adminBefore.items, 'completed_visits').value) + 5).toFixed(2),
    );
  }, 180_000);

  it('the people of an area in a closed week go by the stored path, also where the structure history never had it (B9 nodesFirst LIVE only)', async () => {
    // a node that stood below North when the week was closed and was corrected later so that it never did: its closed row
    // keeps the path Root › North › Ghost, the structure history has no Ghost below North at any time. The shortcut of B9
    // ("facts ever placed below the area", read from the history) would drop the row from North's people
    const south = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: f.nodes.south } });
    const ghost = await h.owner.hierarchyNode.create({
      data: {
        tenantId: f.tenantId,
        treeKey: south.treeKey,
        levelId: south.levelId,
        parentId: f.nodes.root,
        code: 'GHOST',
        name: 'Ghost',
        createdAt: new Date('2026-11-01T00:00:00Z'),
      },
    });
    const worker = await h.owner.user.create({
      data: {
        tenantId: f.tenantId,
        employeeCode: 'KFX-GHOST',
        name: 'Ghost worker',
        mobile: '9100000994',
        status: 'ACTIVE',
        createdAt: new Date('2026-01-01T06:00:00Z'),
      },
    });
    await h.owner.kpiDailyFact.create({
      data: {
        tenantId: f.tenantId,
        userId: worker.id,
        date: new Date(`${FIX.from}T00:00:00Z`),
        edition: 'CLOSED',
        orgNodeId: ghost.id,
        orgPath: [f.nodes.root, f.nodes.north, ghost.id],
        completedVisits: 2,
        dyn: await noFields(),
      },
    });
    const ever = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM hierarchy_closure_history
       WHERE tree_key = 'ORG_REPORTING' AND ancestor_id = ${f.nodes.north}::uuid AND descendant_id = ${ghost.id}::uuid`;
    expect(ever[0]!.n).toBe(0);
    const people = (as: Record<string, string>) =>
      ask<Parts>(as, 'breakdown', { by: 'PEOPLE', codes: ['completed_visits'], subject: subjectOf(f, 'north') });
    // whoever sees everybody: the person is a row of North's closed week
    const all = await people(admin);
    expect(all.rows.map((r) => r.key.id)).toEqual(expect.arrayContaining([f.users.A, f.users.B, worker.id]));
    // the North lead: the person is out of scope today, so hidden — and said so
    const north = (await webLogin(h, f.T.code, '9100000992', DEMO_PASSWORD)).headers;
    const lead = await people(north);
    expect(lead.rows.map((r) => r.key.id)).toEqual(expect.arrayContaining([f.users.A, f.users.B]));
    expect(lead.rows.map((r) => r.key.id)).not.toContain(worker.id);
    expect(lead.hiddenPeople).toBe(true);
  }, 120_000);

  it('a person moved back-dated after the closure: reports with live values and the figures have the same people and totals', async () => {
    const lines = async (code: string, columns: string[]) => {
      const r = await h
        .http()
        .post(`/api/v1/reports/${code}/run`)
        .set(admin)
        .send({
          pageSize: 100,
          columns,
          filters: { period: { periodId: f.periods.week }, nodeId: f.nodes.south },
        });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data as {
        rows: { cells: { day?: string; person: { id: string }; attended?: string } }[];
        totals: { cells: Record<string, string> };
      };
    };
    const days = async () => (await lines('RPT-01', ['day', 'person'])).rows.map((r) => r.cells);
    const people = (rows: { person: { id: string } }[]) => [...new Set(rows.map((r) => r.person.id))].sort();
    // C came to South on Thursday …
    expect((await days()).map((x) => x.day!).sort()[0]).toBe('2027-01-07');
    const before = await report('south');
    const closedBefore = closedOnly(await values('south'));

    // … and the correction says: before the week began
    const { tenantId } = f;
    const own = { tenantId, userId: f.users.C, treeKey: 'ORG_REPORTING' };
    await h.owner.nodeUserAssignment.updateMany({
      where: { ...own, nodeId: f.nodes.north },
      data: { effectiveTo: new Date('2027-01-02T00:00:00Z') },
    });
    await h.owner.nodeUserAssignment.updateMany({
      where: { ...own, nodeId: f.nodes.south },
      data: { effectiveFrom: new Date('2027-01-03T00:00:00Z') },
    });
    await h.owner.kpiDirtyMark.createMany({
      data: ['04', '05', '06', '07', '08', '09'].map((d) => ({
        tenantId,
        userId: f.users.C,
        date: new Date(`2027-01-${d}T00:00:00Z`),
        reason: 'test',
      })),
      skipDuplicates: true,
    });
    await facts();

    const ask1 = { codes: ['attendance_pct'], subject: subjectOf(f, 'south') };
    const [figure] = (await ask<{ items: Value[] }>(admin, 'values', ask1)).items;
    const rows = (await ask<Parts>(admin, 'breakdown', { by: 'PEOPLE', ...ask1 })).rows.map((r) => r.key.id).sort();
    const daily = await days();
    expect(daily.map((x) => x.day!).sort()[0]).toBe('2027-01-04');
    expect(people(daily)).toEqual([f.users.C]);
    const month = await lines('RPT-02', ['person', 'attended', 'attendance_pct']);
    expect(people(month.rows.map((r) => r.cells))).toEqual([f.users.C]);
    expect(rows).toEqual([f.users.C]);
    expect(month.totals.cells.attendance_pct).toBe(figure!.value);
    // what the closure froze stays where it was, in the report as in the figures
    expect(await report('south')).toMatchObject({ rows: before.rows, totals: before.totals });
    expect(closedOnly(await values('south'))).toEqual(closedBefore);
  }, 180_000);

  it('a correction below the depth of the caller is not hinted at (P11-C91, P11-K70)', async () => {
    const { tenantId } = f;
    const o = h.owner;
    const treeKey = 'ORG_REPORTING';
    const { levelId } = await o.hierarchyNode.findUniqueOrThrow({ where: { id: f.nodes.south } });
    const since = new Date('2026-11-01T00:00:00Z');
    /** A node below these, the nearest first, since before the week */
    const node = async (code: string, above: string[]) => {
      const data = { tenantId, treeKey, levelId, parentId: above[0]!, code, name: code, createdAt: since };
      const { id } = await o.hierarchyNode.create({ data });
      const rows = [id, ...above].map((ancestorId, depth) => ({
        tenantId,
        treeKey,
        ancestorId,
        descendantId: id,
        depth,
      }));
      await o.hierarchyClosure.createMany({ data: rows });
      await o.hierarchyClosureHistory.createMany({ data: rows.map((r) => ({ ...r, validFrom: since })) });
      return id;
    };
    const { root } = f.nodes;
    const [a, b] = [await node('DA', [root]), await node('DB', [root])];
    const deep = await node('DD', [a, root]);
    const { id: userId } = await o.user.create({
      data: {
        tenantId,
        employeeCode: 'KFX-DEEP2',
        name: 'Deep two',
        mobile: '9100000995',
        status: 'ACTIVE',
        createdAt: new Date('2026-01-01T06:00:00Z'),
      },
    });
    await o.nodeUserAssignment.create({
      data: { tenantId, treeKey, nodeId: deep, userId, isPrimary: true, effectiveFrom: since },
    });
    await o.kpiDailyFact.create({
      data: {
        tenantId,
        userId,
        date: new Date(`${FIX.from}T00:00:00Z`),
        edition: 'CLOSED',
        orgNodeId: deep,
        orgPath: [root, a, deep],
        plannedVisits: 1,
        dyn: await noFields(),
      },
    });
    await addFixViewer(h, f, {
      name: 'Root reports 1',
      mobile: '9100000996',
      places: [['ORG_REPORTING', root]],
      grants: [
        {
          scope: 'REPORTING_SUBTREE',
          keys: [...new Set([...FIX_MANAGER_KEYS, 'portal.org.access', 'report.standard.view', 'visit.record.view'])],
          depth: 1,
        },
      ],
    });
    const lead = (await webLogin(h, f.T.code, '9100000996', DEMO_PASSWORD)).headers;
    const told = async (as: Record<string, string>) => [
      await corrected(a, 'RPT-05', undefined, as),
      await corrected(b, 'RPT-05', undefined, as),
    ];
    expect([await told(admin), await told(lead)]).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ]);
    // DD hangs below DB from the first day on, as a back-dated restructure writes it
    await o.hierarchyClosureHistory.updateMany({
      where: { tenantId, treeKey, ancestorId: a, descendantId: deep },
      data: { ancestorId: b },
    });
    expect(await told(admin)).toEqual([true, true]);
    expect(await told(lead)).toEqual([undefined, undefined]);
  }, 120_000);
});
