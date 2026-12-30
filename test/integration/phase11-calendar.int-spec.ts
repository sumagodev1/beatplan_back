import { addDays } from '../../src/common/dates.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { addFixViewer, fixId, FIX, grantFix } from '../fixtures/kpi-fix.js';
import { figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Cell = {
  layer: string;
  count: string | null;
  reason?: string;
  movedOn?: string;
  missed?: string;
  items?: { id: string; state: string }[];
  more?: number;
};
type Calendar = {
  subject: { kind: string; id: string; name: string };
  today: string;
  weekStart: number;
  calendarBasis: string;
  mixed: boolean;
  layers: string[];
  omitted: { layer: string; reason: string }[];
  days: {
    date: string;
    off: { kind: string; name: string | null; half: boolean; optional: boolean }[];
    cells: Cell[];
  }[];
};

/** The measure of each layer and of its parts, read here through saved KPIs of their own (never calculated here). */
const MEASURES = {
  planned_visits: 'planned_visits',
  completed_visits: 'completed_visits',
  pending_visits: 'pending_visits',
  tasks: 'tasks_due',
  leave: 'leave_days',
  attendance: 'attended_days',
  movedOn: 'carry_forward_count',
  missed: 'missed_visits',
} as const;
const kpiOf = (m: string) => `cal_${m}`;
const plain = (v: string | null) => (v === null ? null : v.replace(/0+$/, '').replace(/\.$/, ''));

/**
 * PHASE11_CONTRACT §7.1 (B9, tests §11.2): a cell is the KPI of that day, layers without a key, scope of managers and
 * employees, tasks of today and later, holidays and weekly offs, tenant isolation. On KPI-FIX: Monday 2027-01-11 10:00
 * in Kolkata; A and B in North, C in North until Wednesday, then South.
 */
describeDb('Phase 11 B9 — calendar (§7.1)', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  const FROM = FIX.from;
  const TO = addDays(FIX.today, 3);

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KCL');
    for (const m of new Set(Object.values(MEASURES)))
      await o.kpi(kpiOf(m), 'COUNT', [
        { formula: { kind: 'SUM', numerator: { [m]: 1 }, scale: 1 }, from: '2026-01-01' },
      ]);
    admin = await o.start();
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const get = (s: WebSession, query: Record<string, string>, path = '/api/v1/insights/calendar') =>
    h.http().get(path).query(query).set(s.headers);
  const calendar = async (s: WebSession, query: Record<string, string>): Promise<Calendar> => {
    const r = await get(s, { from: FROM, to: TO, ...query });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Calendar;
  };
  const cell = (c: Calendar, day: string, layer: string) =>
    c.days.find((d) => d.date === day)!.cells.find((x) => x.layer === layer);

  it('a cell is the KPI of that day: person and node, every layer and its parts', async () => {
    const subjects: { query: Record<string, string>; subject: { kind: 'USER' | 'NODE'; id: string } }[] = [
      { query: { userId: o.f.users.A }, subject: { kind: 'USER', id: o.f.users.A } },
      { query: { nodeId: o.f.nodes.north }, subject: { kind: 'NODE', id: o.f.nodes.north } },
    ];
    for (const s of subjects) {
      const c = await calendar(admin, s.query);
      expect(c.layers).toEqual([
        'planned_visits',
        'completed_visits',
        'pending_visits',
        'tasks',
        'leave',
        'attendance',
      ]);
      expect(c.omitted).toEqual([]);
      for (const day of FIX.days) {
        const v = await o.values(admin, {
          codes: [...new Set(Object.values(MEASURES))].map(kpiOf),
          subject: s.subject,
          period: { from: day, to: day },
        });
        const kpi = (m: string) => plain(v.items.find((i) => i.code === kpiOf(m))!.value);
        for (const layer of [
          'planned_visits',
          'completed_visits',
          'pending_visits',
          'tasks',
          'leave',
          'attendance',
        ] as const)
          expect(cell(c, day, layer)!.count, `${JSON.stringify(s.subject)} ${day} ${layer}`).toBe(kpi(MEASURES[layer]));
        expect(cell(c, day, 'planned_visits')!.movedOn ?? '0').toBe(kpi(MEASURES.movedOn));
        expect(cell(c, day, 'pending_visits')!.missed ?? '0').toBe(kpi(MEASURES.missed));
      }
    }
  });

  it('days after today: no base, except planned visits and tasks', async () => {
    const c = await calendar(admin, { userId: o.f.users.A });
    const later = addDays(FIX.today, 2);
    for (const layer of ['completed_visits', 'pending_visits', 'leave', 'attendance'])
      expect(cell(c, later, layer)).toMatchObject({ count: null, reason: 'NO_BASE' });
    expect(cell(c, later, 'planned_visits')!.count).not.toBeNull();
    expect(cell(c, later, 'tasks')!.count).toBe('0');
  });

  it('a person: the items behind a cell, as many as the cell counts where the rule is the same', async () => {
    const c = await calendar(admin, { userId: o.f.users.A });
    for (const day of FIX.days)
      for (const layer of ['planned_visits', 'completed_visits', 'tasks']) {
        const x = cell(c, day, layer)!;
        expect((x.items ?? []).length + (x.more ?? 0), `${day} ${layer}`).toBe(Number(x.count));
      }
    const node = await calendar(admin, { nodeId: o.f.nodes.north });
    expect(node.days[0]!.cells[0]!.items).toBeUndefined();
  });

  it('tasks: a task due today is counted today; asked tomorrow it is a past day and the KPI; a cancelled one never', async () => {
    const tw = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: o.tenantId, key: 'task', isPublished: true },
    });
    const states = (tw.definition as { states: { code: string; category: string }[] }).states;
    const state = (cat: string) => states.find((s) => s.category === cat)!.code;
    const task = (title: string, cat: string) =>
      h.owner.task.create({
        data: {
          tenantId: o.tenantId,
          batchId: fixId(o.f.T.code, 'cal.batch'),
          title,
          categoryCode: 'GENERAL',
          dueAt: new Date(`${FIX.today}T12:30:00Z`), // 18:00 in Kolkata, after "now"
          assigneeUserId: o.f.users.A,
          status: state(cat),
          workflowVersion: tw.version,
        },
      });
    const before = Number(cell(await calendar(admin, { userId: o.f.users.A }), FIX.today, 'tasks')!.count);
    await task('due today', 'OPEN');
    await task('cancelled today', 'CANCELLED');
    const today = await calendar(admin, { userId: o.f.users.A });
    expect(cell(today, FIX.today, 'tasks')!.count).toBe(String(before + 1));
    expect(cell(today, FIX.today, 'tasks')!.items!.map((i) => i.state)).not.toContain(state('CANCELLED'));
    // the KPI of today does not count it yet (not due yet): the calendar says what is due that day
    const kpiToday = await o.values(admin, {
      codes: [kpiOf('tasks_due')],
      subject: { kind: 'USER', id: o.f.users.A },
      period: { from: FIX.today, to: FIX.today },
    });
    expect(Number(kpiToday.items[0]!.value)).toBeLessThan(before + 1);

    // the next day: yesterday is a past day, its cell is the KPI again, which now counts the open task
    // (the night's rollover marks yesterday again, as in production)
    const tomorrow = addDays(FIX.today, 1);
    try {
      const next = await o.at(`${tomorrow}T04:30:00.000Z`);
      await h.app.get(InsightsFactsJob).runTenant(o.tenantId, {
        day: tomorrow,
        hhmm: '00:30',
        now: new Date(`${tomorrow}T04:30:00Z`),
        only: ['rollover', 'marks'],
      });
      const c = await calendar(next, { userId: o.f.users.A });
      const kpi = await o.values(next, {
        codes: [kpiOf('tasks_due')],
        subject: { kind: 'USER', id: o.f.users.A },
        period: { from: FIX.today, to: FIX.today },
      });
      expect(cell(c, FIX.today, 'tasks')!.count).toBe(plain(kpi.items[0]!.value));
      expect(cell(c, FIX.today, 'tasks')!.count).toBe(String(before + 1));
    } finally {
      admin = await o.at(FIX.now);
    }
  });

  it('layers without a key are omitted, never a 403; my own calendar needs no key', async () => {
    const planner = fixId(o.f.T.code, 'viewer.cal-planner');
    await addFixViewer(h, o.f, {
      name: 'cal-planner',
      mobile: '9100009901',
      places: [['ORG_REPORTING', o.f.nodes.north]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', 'plan.record.view'] }],
    });
    expect(planner).toBeTruthy();
    const s = await webLogin(h, o.f.T.code, '9100009901', DEMO_PASSWORD);
    const c = await calendar(s, { userId: o.f.users.A });
    expect(c.layers).toEqual(['planned_visits', 'pending_visits']);
    expect(c.omitted).toEqual(
      ['completed_visits', 'tasks', 'leave', 'attendance'].map((layer) => ({ layer, reason: 'PERMISSION' })),
    );
    // A with no view key at all: the own calendar has every layer
    await grantFix(h, o.f, o.f.users.A, [{ scope: 'OWN', keys: ['portal.org.access'] }]);
    const me = await webLogin(h, o.f.T.code, '9000000010', DEMO_PASSWORD);
    const mine = await calendar(me, { mine: '1' });
    expect(mine.subject).toMatchObject({ kind: 'ME', id: o.f.users.A });
    expect(mine.layers).toHaveLength(6);
    expect(mine.calendarBasis).toBe('PERSON');
    // …but somebody else's calendar is refused: no key at all = 403, never somebody's data
    expect((await get(me, { from: FROM, to: TO, userId: o.f.users.B })).status).toBe(403);
  });

  it('filter options of the calendar and the map: what a layer I hold opens, never more', async () => {
    await addFixViewer(h, o.f, {
      name: 'cal-filter',
      mobile: '9100009903',
      places: [['ORG_REPORTING', o.f.nodes.north]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', 'plan.record.view', 'customer.record.view'] }],
    });
    const lead = await webLogin(h, o.f.T.code, '9100009903', DEMO_PASSWORD);
    const ask = (who: WebSession, q: Record<string, string>) =>
      h.http().get('/api/v1/insights/filter-options').query(q).set(who.headers);
    for (const surface of ['CALENDAR', 'MAP']) {
      const nodes = await ask(lead, { for: surface, kind: 'NODE', pageSize: '50' });
      expect(nodes.status, JSON.stringify(nodes.body)).toBe(200);
      const ids = (nodes.body.data.items as { id: string }[]).map((i) => i.id);
      expect(ids).toContain(o.f.nodes.north);
      expect(ids).not.toContain(o.f.nodes.south);
      const people = await ask(lead, { for: surface, kind: 'EMPLOYEE', pageSize: '50' });
      expect(people.status).toBe(200);
      expect((people.body.data.items as { id: string }[]).map((i) => i.id)).toContain(o.f.users.A);
    }
    // no layer of the screen held at all: refused, never an empty list that looks like "nobody"
    await addFixViewer(h, o.f, {
      name: 'cal-none',
      mobile: '9100009904',
      places: [['ORG_REPORTING', o.f.nodes.north]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: ['portal.org.access'] }],
    });
    const none = await webLogin(h, o.f.T.code, '9100009904', DEMO_PASSWORD);
    expect((await ask(none, { for: 'CALENDAR', kind: 'NODE' })).status).toBe(403);
  });

  it('scope: a manager of North sees North and its people; South and its people are 404', async () => {
    await addFixViewer(h, o.f, {
      name: 'cal-lead',
      mobile: '9100009902',
      places: [['ORG_REPORTING', o.f.nodes.north]],
      grants: [{ scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', 'plan.record.view', 'visit.record.view'] }],
    });
    const s = await webLogin(h, o.f.T.code, '9100009902', DEMO_PASSWORD);
    expect((await calendar(s, { nodeId: o.f.nodes.north })).layers).toEqual([
      'planned_visits',
      'completed_visits',
      'pending_visits',
    ]);
    expect((await get(s, { from: FROM, to: TO, nodeId: o.f.nodes.south })).status).toBe(404);
    expect((await get(s, { from: FROM, to: TO, userId: o.f.users.C })).status).toBe(404);
    const day = await get(
      s,
      { date: FIX.from, nodeId: o.f.nodes.north, layer: 'completed_visits' },
      '/api/v1/insights/calendar/day',
    );
    expect(day.status, JSON.stringify(day.body)).toBe(200);
    const total = cell(await calendar(admin, { nodeId: o.f.nodes.north }), FIX.from, 'completed_visits')!.count;
    const sum = (day.body.data.rows as { count: string | null }[]).reduce((a, r) => a + Number(r.count ?? 0), 0);
    expect(sum).toBeLessThanOrEqual(Number(total));
    expect(day.body.data.total.count).toBe(String(sum));
    expect(
      (
        await get(
          s,
          { date: FIX.from, nodeId: o.f.nodes.south, layer: 'completed_visits' },
          '/api/v1/insights/calendar/day',
        )
      ).status,
    ).toBe(404);
    expect(
      (await get(s, { date: FIX.from, nodeId: o.f.nodes.north, layer: 'leave' }, '/api/v1/insights/calendar/day'))
        .status,
    ).toBe(403);
  });

  it('holidays and weekly offs: the person’s own calendar; a node says it shows the default and whether people differ', async () => {
    const cal = await h.owner.calendar.findFirstOrThrow({
      where: { tenantId: o.tenantId, isDefault: true, deletedAt: null },
    });
    const sunday = '2027-01-10';
    await h.owner.weeklyOff.deleteMany({ where: { calendarId: cal.id } });
    await h.owner.weeklyOff.create({
      data: {
        tenantId: o.tenantId,
        calendarId: cal.id,
        weekday: 7,
        weeks: [],
        halfDay: false,
        effectiveFrom: new Date('2026-01-01'),
      },
    });
    await h.owner.holiday.create({
      data: {
        tenantId: o.tenantId,
        calendarId: null,
        date: new Date('2027-01-06T00:00:00Z'),
        name: 'Founders day',
        labels: { en: 'Founders day', hi: 'स्थापना दिवस', mr: 'स्थापना दिवस' },
        typeCode: 'PUBLIC',
        optional: false,
      },
    });
    const node = await calendar(admin, { nodeId: o.f.nodes.north });
    expect(node.calendarBasis).toBe('ORG_DEFAULT');
    expect(node.mixed).toBe(false);
    expect(node.days.find((d) => d.date === sunday)!.off).toEqual([
      { kind: 'WEEKLY_OFF', name: null, half: false, optional: false },
    ]);
    expect(node.days.find((d) => d.date === '2027-01-06')!.off).toEqual([
      { kind: 'HOLIDAY', name: 'Founders day', half: false, optional: false },
    ]);
    // a holiday of territory T1 (where A and B are): A sees it, the node says its people differ
    await h.owner.holiday.create({
      data: {
        tenantId: o.tenantId,
        territoryNodeId: o.f.nodes.t1,
        date: new Date('2027-01-05T00:00:00Z'),
        name: 'T1 fair',
        labels: { en: 'T1 fair' },
        typeCode: 'PUBLIC',
        optional: false,
      },
    });
    const a = await calendar(admin, { userId: o.f.users.A });
    expect(a.days.find((d) => d.date === '2027-01-05')!.off.map((x) => x.name)).toEqual(['T1 fair']);
    const again = await calendar(admin, { nodeId: o.f.nodes.north });
    expect(again.mixed).toBe(true);
    expect(again.days.find((d) => d.date === '2027-01-05')!.off).toEqual([]);
  });

  it('rules of the request: at most 42 days, one subject, known layers', async () => {
    expect((await get(admin, { from: FROM, to: addDays(FROM, 42) })).status).toBe(400);
    expect((await get(admin, { from: TO, to: FROM })).status).toBe(400);
    expect((await get(admin, { from: FROM, to: TO, userId: o.f.users.A, nodeId: o.f.nodes.north })).status).toBe(400);
    expect((await get(admin, { from: FROM, to: TO, layers: 'tasks,nope' })).status).toBe(400);
    const only = await calendar(admin, { userId: o.f.users.A, layers: 'leave,tasks' });
    expect(only.layers).toEqual(['tasks', 'leave']);
  });

  it('tenant isolation: another organization’s person or node is 404, its own calendar holds nothing of ours', async () => {
    const T = await seedTestTenant(h, 'KCX');
    const other = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    expect((await get(other, { from: FROM, to: TO, userId: o.f.users.A })).status).toBe(404);
    expect((await get(other, { from: FROM, to: TO, nodeId: o.f.nodes.north })).status).toBe(404);
    expect(
      (
        await get(
          other,
          { date: FIX.from, nodeId: o.f.nodes.north, layer: 'planned_visits' },
          '/api/v1/insights/calendar/day',
        )
      ).status,
    ).toBe(404);
  });
});
