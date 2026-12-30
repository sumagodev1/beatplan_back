import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { expected, FIX_CODES, FIX_SUBJECTS, subjectOf } from '../fixtures/kpi-fix-expected.js';
import {
  addFixTargets,
  addFixViewer,
  addKpiFixB3c,
  buildKpiFix,
  FIX,
  FIX_MANAGER_KEYS,
  fixId,
  grantFix,
  type KpiFix,
  lateVisitOfB,
} from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, login, webLogin } from '../support/harness.js';

/**
 * docs/generated/kpi-fix.json (PHASE11_CONTRACT §2.10a): real answers of the API on KPI-FIX, for the tests and the mock
 * servers of web and phone. `npm run kpi-fixture` writes the file; without UPDATE_KPI_FIX the answers must equal it.
 */
const FILE = path.resolve('docs/generated/kpi-fix.json');
const UPDATE = process.env.UPDATE_KPI_FIX === '1';

type Json = Record<string, unknown>;
type Case = {
  name: string;
  as: string;
  method: 'GET' | 'POST';
  path: string;
  request: Json | null;
  status: number;
  response: Json;
};
type Value = { code: string; value: string | null; reason?: string };

describeDb('Phase 11 B4a — kpi-fix.json, the answers of KPI-FIX as a file (§2.10a)', () => {
  let h: Harness;
  let f: KpiFix;
  let sales = '';
  const as: Record<string, Record<string, string>> = {};
  const names = new Map<string, string>();
  const steps: Record<string, Case[]> = {};
  const week = { from: FIX.from, to: FIX.to };

  const facts = () =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KFJ',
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
    // only the nodes of the fixture: the seeded ones of a test organization are not part of §2.10
    const mine = Object.values(f.nodes);
    // … nor are its people
    await h.owner.nodeUserAssignment.deleteMany({
      where: { tenantId, userId: { notIn: Object.values(f.users) } },
    });
    await h.owner.$executeRaw`DELETE FROM hierarchy_closure_history
      WHERE tenant_id = ${tenantId}::uuid AND descendant_id <> ALL(${mine}::uuid[])`;
    await h.owner.hierarchyNode.updateMany({
      where: { tenantId, id: { notIn: mine } },
      data: { deletedAt: new Date('2026-10-01T00:00:00Z') },
    });
    await h.owner.kpiDefinition.updateMany({
      where: { tenantId, code: 'productivity_score' },
      data: { active: true },
    });
    sales = (await addFixTargets(h, f)).sales;
    // the managers got their place on Monday: they are in no list of the week
    const { north, root } = f.nodes;
    const manager = (name: string, mobile: string, node: string, keys: string[], depth?: number) =>
      addFixViewer(h, f, {
        name,
        mobile,
        places: [['ORG_REPORTING', node, FIX.today]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys, ...(depth ? { depth } : {}) }],
      });
    const viewers = {
      managerNorth: await manager('Manager North', '9000010001', north, FIX_MANAGER_KEYS),
      noTasks: await manager(
        'Manager without tasks',
        '9000010002',
        north,
        FIX_MANAGER_KEYS.filter((k) => k !== 'task.record.view'),
      ),
      teamLeader: await manager('Team Leader', '9000010003', root, FIX_MANAGER_KEYS, 1),
      auditor: await addFixViewer(h, f, {
        name: 'Auditor',
        mobile: '9000010004',
        places: [],
        grants: [{ scope: 'ORG', keys: ['portal.org.access', 'audit.log.view'] }],
      }),
    };
    await grantFix(h, f, f.users.A, [{ scope: 'OWN', keys: ['mobile.app.access', 'visit.record.view'] }]);
    await facts();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));

    const web = async (who: string) => (await webLogin(h, f.T.code, who, DEMO_PASSWORD)).headers;
    as.orgAdmin = await web(f.T.adminEmail);
    as.managerNorth = await web('9000010001');
    as.noTasks = await web('9000010002');
    as.teamLeader = await web('9000010003');
    as.auditor = await web('9000010004');
    as.A = (await login(h, f.T.code, '9000000010')).headers;

    const name = (real: string, label: string) => names.set(real, fixId('KPI-FIX', label));
    for (const [k, id] of Object.entries(f.nodes)) name(id, `node.${label(k)}`);
    for (const [k, id] of Object.entries(f.users)) name(id, `user.${k}`);
    for (const [k, id] of Object.entries(viewers)) name(id, `user.${k}`);
    name(f.periods.week, 'period.week');
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const label = (k: string) => (/^t\d$/.test(k) ? k.toUpperCase() : k[0]!.toUpperCase() + k.slice(1));
  /** Constant ids and times: the same file on every machine and day. */
  const fixed = <T>(x: T): T => {
    let text = JSON.stringify(x);
    for (const [real, id] of names) text = text.replaceAll(real, id);
    return JSON.parse(text, (k, v: unknown) => (k === 'asOf' || k === 'generatedAt' ? FIX.now : v)) as T;
  };

  const ask = async (step: string, name: string, who: string, p: string, request: Json | null): Promise<Json> => {
    const method = request ? 'POST' : 'GET';
    const http = request ? h.http().post(`/api/v1${p}`).send(request) : h.http().get(`/api/v1${p}`);
    const r = await http.set(as[who]!);
    const body = r.body as { data?: Json; error?: Json };
    // the id of the request and texts that name no rule are not part of the contract
    const { code, details } = (body.error ?? {}) as { code?: string; details?: unknown };
    const response = body.data ?? { code, ...(details ? { details } : {}) };
    (steps[step] ??= []).push(fixed({ name, as: who, method, path: p, request, status: r.status, response }));
    return { status: r.status, ...response };
  };
  const shown = (items: unknown) => Object.fromEntries((items as Value[]).map((x) => [x.code, x.value ?? x.reason]));

  const run = async (step: '1' | '2a') => {
    const values = (name: string, who: string, body: Json, p = '/kpis/values') =>
      ask(step, name, who, p, { period: week, ...body });
    const codes = [...FIX_CODES];
    for (const who of FIX_SUBJECTS) {
      const r = await values(`values ${label(who)}`, 'orgAdmin', { codes, subject: subjectOf(f, who) });
      expect(shown(r.items), `${step} ${who}`).toEqual(expected(step, who));
      expect(r.omitted).toEqual([]);
    }
    for (const who of ['area', 't1', 't2'])
      await values(`values ${label(who)}`, 'orgAdmin', { codes, subject: subjectOf(f, who) });
    const me = await values('values ME', 'A', { codes, subject: { kind: 'ME' } }, '/mobile/kpis/values');
    expect(shown(me.items)).toEqual(expected(step, 'A'));

    const target = { codes: ['target_achievement_pct', 'gap'], period: { periodId: f.periods.week } };
    const goal = async (who: string, targetType: string) => {
      const r = await values(`target ${label(who)} ${targetType}`, 'orgAdmin', {
        ...target,
        targetType,
        subject: subjectOf(f, who),
      });
      expect(r.status, JSON.stringify(r)).toBe(200);
      return Object.values(shown(r.items));
    };
    const visits = 'VISIT';
    expect(await goal('A', sales)).toEqual(['75.02', '799.25']);
    expect(await goal('north', sales)).toEqual(['65.01', '2099.25']);
    expect(await goal('B', visits)).toEqual(step === '1' ? ['60.00', '2.00'] : ['80.00', '1.00']);
    expect(await goal('A', visits)).toEqual(['100.00', '0.00']);
    expect(await goal('A', 'NEW_CUSTOMER')).toEqual(['200.00', '-1.00']);
    expect(await goal('C', sales)).toEqual(['NO_BASE', '-800.00']);

    const trend = ['planned_visits', 'completed_visits', 'sales_value', 'distance_travelled', 'visit_adherence_pct'];
    const north = subjectOf(f, 'north');
    const r = await values('North compare and trend by day', 'orgAdmin', {
      codes: trend,
      subject: north,
      compare: 'PREVIOUS',
      bucket: 'DAY',
    });
    for (const v of r.items as (Value & { previous: string | null; previousReason?: string; trend: Value[] })[]) {
      if (v.code === 'planned_visits') expect(v.previous).toBe('0.00');
      if (v.code === 'visit_adherence_pct') expect([v.previous, v.previousReason]).toEqual([null, 'NO_BASE']);
      else expect(v.previousReason).toBeUndefined();
      if (/^(planned|completed)_visits$|^sales_value$/.test(v.code))
        expect(
          v.trend.reduce((a, t) => a + Number(t.value), 0),
          v.code,
        ).toBeCloseTo(Number(v.value), 2);
    }

    const table = async (name: string, who: string, body: Json) => {
      const x = await ask(step, name, who, '/kpis/breakdown', { period: week, codes: codes.slice(0, 10), ...body });
      const rows = (x.rows as { key: { id?: string }; values: Value[] }[]).map((o) => [o.key.id, shown(o.values)]);
      return { rows: Object.fromEntries(rows) as Json, totals: shown(x.totals), hiddenPeople: x.hiddenPeople };
    };
    const first = (who: 'A' | 'B' | 'north' | 'south' | 'root') =>
      Object.fromEntries(Object.entries(expected(step, who)).slice(0, 10));
    const children = await table('Root by child node', 'orgAdmin', {
      by: 'CHILD_NODES',
      subject: subjectOf(f, 'root'),
    });
    expect(children).toEqual({
      rows: { [f.nodes.north]: first('north'), [f.nodes.south]: first('south') },
      totals: first('root'),
      hiddenPeople: undefined,
    });
    const people = await table('North by person', 'orgAdmin', { by: 'PEOPLE', subject: north });
    expect(Object.keys(people.rows).sort()).toEqual(Object.values(f.users).sort());
    expect(people).toMatchObject({
      rows: { [f.users.A]: first('A'), [f.users.B]: first('B') },
      totals: first('north'),
    });
    await table('North by day', 'orgAdmin', { by: 'DAY', subject: north, codes: trend });

    const mine = await values('Manager North: my node', 'managerNorth', { codes });
    // everything of the node, but the distance and the tracked time only of people the manager can see today
    expect(shown(mine.items)).toEqual({
      ...expected(step, 'north'),
      distance_travelled: '66.50',
      tracking_compliance_pct: '84.38', // (1 800 + 900) / (2 000 + 1 200)
    });
    const list = await table('Manager North: my people', 'managerNorth', { by: 'PEOPLE' });
    expect(Object.keys(list.rows).sort()).toEqual([f.users.A, f.users.B].sort());
    expect(list.totals.planned_visits).toBe('15.00');
    expect(list.hiddenPeople).toBe(true);
    for (const who of ['south', 'C'])
      expect(
        (await values(`Manager North: ${label(who)}`, 'managerNorth', { codes, subject: subjectOf(f, who) })).status,
      ).toBe(404);
    const less = await values('A manager without task.record.view', 'noTasks', { codes });
    expect(less.omitted).toEqual([
      { code: 'task_completion_pct', reason: 'PERMISSION' },
      { code: 'productivity_score', reason: 'PERMISSION' },
    ]);

    const key = 'visit_adherence_pct,distance_travelled';
    const options = async (who: string, kind: string) => {
      const o = await ask(
        step,
        `filter options ${who} ${kind}`,
        who,
        `/insights/filter-options?for=KPI&key=${key}&kind=${kind}`,
        null,
      );
      return {
        status: o.status,
        available: o.available,
        names: (o.items as { name: string }[] | undefined)?.map((i) => i.name),
      };
    };
    for (const [who, kind, list_] of [
      ['managerNorth', 'NODE', ['North']],
      ['managerNorth', 'EMPLOYEE', ['Manager North', 'Manager without tasks', 'Person A', 'Person B']],
      ['teamLeader', 'NODE', ['Root', 'North', 'South']],
      [
        'teamLeader',
        'EMPLOYEE',
        ['Manager North', 'Manager without tasks', 'Person A', 'Person B', 'Person C', 'Team Leader'],
      ],
    ] as const)
      expect(await options(who, kind)).toEqual({ status: 200, available: true, names: list_ });
    expect(await options('managerNorth', 'TERRITORY_NODE')).toEqual({ status: 200, available: false, names: [] });
    expect((await options('auditor', 'EMPLOYEE')).status).toBe(403);
  };

  it('step 1: every answer has the numbers of §2.10', () => run('1'), 60_000);

  it('step 2a: late data before the closure', async () => {
    await lateVisitOfB(h, f);
    await facts();
    await run('2a');
  }, 60_000);

  it('the file equals the answers', () => {
    const ids = Object.fromEntries(
      [
        ...Object.keys(f.nodes).map((k) => `node.${label(k)}`),
        ...Object.keys(f.users).map((k) => `user.${k}`),
        ...['managerNorth', 'noTasks', 'teamLeader', 'auditor'].map((k) => `user.${k}`),
        'period.week',
      ].map((k) => [k, fixId('KPI-FIX', k)]),
    );
    const file = {
      formatVersion: 1,
      clock: { now: FIX.now, today: FIX.today, timeZone: FIX.timeZone, weekStart: 'MON' },
      period: week,
      currency: 'INR',
      ids,
      steps,
    };
    const text = `${JSON.stringify(file, null, 1)}\n`;
    // nothing of this run: no other id, no e-mail or phone
    const known = new Set(Object.values(ids));
    expect((text.match(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g) ?? []).filter((x) => !known.has(x))).toEqual([]);
    expect(text).not.toMatch(/@|\b9000\d{6}\b/);
    expect(text).not.toContain(f.T.code);
    if (UPDATE) {
      mkdirSync(path.dirname(FILE), { recursive: true });
      // step 2b is written by phase11-kpi-fix-2b (a closed week, its own organization): kept as it is
      const before = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, 'utf8')) as typeof file) : null;
      const b2 = before?.steps['2b'];
      writeFileSync(FILE, b2 ? `${JSON.stringify({ ...file, steps: { ...steps, '2b': b2 } }, null, 1)}\n` : text);
    }
    expect(existsSync(FILE), 'run npm run kpi-fixture').toBe(true);
    // B4b adds step 2b to the file
    const saved = JSON.parse(readFileSync(FILE, 'utf8')) as typeof file;
    expect({ ...saved, steps: { '1': saved.steps['1'], '2a': saved.steps['2a'] } }).toEqual(JSON.parse(text));
  });
});
