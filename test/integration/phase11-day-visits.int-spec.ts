import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, FIX_MANAGER_KEYS, grantFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Counts = { planned: number; done: number; plannedDone: number; unplannedDone: number; missed: number };
type Page = Omit<Counts, 'done'> & {
  completed: number;
  inProgress: number;
  unplanned: number;
  rejected: number;
  byStatus: { status: string; labels: Record<string, string>; category: string | null; count: number }[];
  byUser: (Omit<Counts, 'done'> & { userId: string; completed: number })[];
};
type Row = { id: string; moved: boolean; status: string; statusCategory: string | null; flags: string[] };

const OLD = 90;
const TODAY = { from: FIX.today, to: FIX.today };

/**
 * Today's visits (PHASE11_CONTRACT §3.3, P11-C78): figure, card, monitoring page and live team give the same numbers for
 * a person, a team and the organization, on a day with a visit done under an older workflow version, a rejected
 * unplanned visit, a moved visit and an unplanned visit that counts. Region > Team T (Tina), Team U (Uma); Other (Omar).
 */
describeDb('Phase 11 — the visits of today are counted once', () => {
  let h: Harness;
  let o: FigureOrg;
  let manager: WebSession;
  let head: WebSession;
  let tina: WebSession;
  const v: Record<string, string> = {};

  const get = async <T>(s: WebSession, path: string, q: Record<string, string> = {}): Promise<T> => {
    const r = await h.http().get(`/api/v1${path}`).query(q).set(s.headers);
    expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(200);
    return r.body.data as T;
  };
  const pick = (x: Counts): Counts => ({
    planned: x.planned,
    done: x.done,
    plannedDone: x.plannedDone,
    unplannedDone: x.unplannedDone,
    missed: x.missed,
  });
  const card = async (s: WebSession, key: string, widget: string, filters: object = {}): Promise<Counts> => {
    const w = await h.owner.dashboardWidget.findFirstOrThrow({
      where: { tenantId: o.tenantId, widgetKey: widget, template: { key } },
    });
    const r = await h.http().post(`/api/v1/dashboards/widgets/${w.id}/data`).set(s.headers).send(filters);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data.data as Counts & { visits?: Counts };
    return pick(d.visits ?? d);
  };
  const page = (s: WebSession, q: Record<string, string> = {}) =>
    get<Page>(s, '/admin/visits/summary', { date: FIX.today, ...q });
  const counted = (p: Omit<Counts, 'done'> & { completed: number }) => pick({ ...p, done: p.completed });
  const figure = async (s: WebSession, subject: object): Promise<Counts> => {
    const codes = ['planned_visits', 'completed_visits', 'unplanned_visits', 'missed_visits'];
    const { items } = await o.values(s, { codes, subject, period: TODAY });
    const [planned, done, unplannedDone, missed] = codes.map((c) => Number(items.find((i) => i.code === c)!.value));
    return {
      planned: planned!,
      done: done!,
      plannedDone: done! - unplannedDone!,
      unplannedDone: unplannedDone!,
      missed: missed!,
    };
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'DVC');
    const { tenantId } = o;
    for (const [name, parent] of [
      ['Region', 'Root'],
      ['Team T', 'Region'],
      ['Team U', 'Region'],
      ['Other', 'Root'],
    ] as const)
      await o.node(name, parent);
    await o.person('Tina', 'Team T');
    await o.person('Uma', 'Team U');
    await o.person('Omar', 'Other');
    const now = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'visit', isPublished: true },
      orderBy: { version: 'desc' },
    });
    // an older version: "done" and "in progress" had other codes, and COMPLETED meant that the visit was called off
    const state = (code: string, category: string) => ({ code, category, labels: { en: `Old ${code}` } });
    await h.owner.workflowDefinition.create({
      data: {
        ...{ tenantId, key: 'visit', version: OLD, isPublished: false },
        definition: {
          ...(now.definition as object),
          states: [
            { ...state('PLANNED', 'OPEN'), initial: true },
            state('WAITING', 'OPEN'),
            state('ON_SITE', 'IN_PROGRESS'),
            state('FINISHED', 'DONE'),
            state('COMPLETED', 'CANCELLED'),
          ],
          transitions: [],
        },
      },
    });
    const plans = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'plan', isPublished: true },
      orderBy: { version: 'desc' },
    });
    const live = (plans.definition as { states: { code: string; category: string }[] }).states.find(
      (x) => x.category === 'IN_PROGRESS',
    )!.code;
    const later = await h.owner.planningPeriod.create({
      data: { tenantId, kind: 'WEEK', startDate: D('2027-01-18'), endDate: D('2027-01-24') },
    });
    const plan: Record<string, string> = {};
    const nodeOf: Record<string, string> = { Tina: o.n['Team T']!, Uma: o.n['Team U']!, Omar: o.n.Other! };
    for (const name of ['Tina', 'Uma', 'Omar'])
      for (const [week, periodId] of [
        ['now', o.f.periods.nextWeek],
        ['later', later.id],
      ] as const) {
        const p = await h.owner.plan.create({
          data: {
            ...{ tenantId, periodId, kind: 'WEEK', ownerUserId: o.p[name]!, nodeId: nodeOf[name]! },
            ...{ status: live, workflowVersion: plans.version },
          },
        });
        plan[`${name}.${week}`] = p.id;
      }
    const customerId = (await h.owner.customer.findFirstOrThrow({ where: { tenantId } })).id;
    const visit = async (name: string, who: string, status: string, more: object = {}) => {
      const x = await h.owner.visit.create({
        data: {
          ...{ id: randomUUID(), tenantId, userId: o.p[who]!, customerId, plannedDate: D(FIX.today), status },
          ...{ workflowVersion: now.version, ...more },
        },
      });
      v[name] = x.id;
      return x.id;
    };
    const item = async (who: string, state: string, visitId: string | null, more: object = {}, week = 'now') =>
      (
        await h.owner.planItem.create({
          data: {
            ...{ id: randomUUID(), tenantId, planId: plan[`${who}.${week}`]!, userId: o.p[who]!, date: D(FIX.today) },
            ...{ itemType: 'VISIT', state, customerId, visitId, ...more },
          },
        })
      ).id;
    const planned = async (name: string, who: string, state: string, status: string, more: object = {}) => {
      const visitId = await visit(name, who, status, more);
      const id = await item(who, state, visitId);
      await h.owner.visit.update({ where: { id: visitId }, data: { planItemId: id } });
      return id;
    };
    // Tina: done under the older version, in progress under it, still open, and one that this version calls off
    await planned('old', 'Tina', 'EXECUTED', 'FINISHED', { workflowVersion: OLD });
    await planned('oldActive', 'Tina', 'PLANNED', 'ON_SITE', { workflowVersion: OLD });
    await planned('open', 'Tina', 'PLANNED', 'PLANNED', { sequence: 2 });
    await planned('oldOpen', 'Tina', 'PLANNED', 'WAITING', { sequence: 1, workflowVersion: OLD });
    await planned('oldOff', 'Tina', 'CANCELLED', 'COMPLETED', { workflowVersion: OLD });
    // moved inside the week: it counts on its new day; into another week: it stays planned here, and missed
    const moved = await planned('moved', 'Tina', 'RESCHEDULED', 'CANCELLED');
    await item('Tina', 'PLANNED', null, { originItemId: moved, date: D('2027-01-13') });
    const carried = await planned('carried', 'Tina', 'CARRIED_FORWARD', 'CANCELLED', { missedReason: 'OTHER' });
    await item('Tina', 'PLANNED', null, { originItemId: carried, date: D('2027-01-19') }, 'later');
    await h.owner.exceptionEvent.create({
      data: {
        ...{ tenantId, userId: o.p.Tina!, kind: 'MISSED', date: D(FIX.today), source: 'JOB' },
        ...{ planItemId: carried, visitId: v.carried! },
      },
    });
    await visit('unplanned', 'Tina', 'COMPLETED', { source: 'UNPLANNED' });
    await visit('rejected', 'Tina', 'COMPLETED', { source: 'UNPLANNED', flags: ['UNPLANNED_REJECTED'] });
    await planned('uma', 'Uma', 'EXECUTED', 'COMPLETED');
    await planned('umaMissed', 'Uma', 'MISSED', 'CANCELLED', { missedReason: 'OTHER' });
    await visit('omarRejected', 'Omar', 'COMPLETED', { source: 'UNPLANNED', flags: ['UNPLANNED_REJECTED'] });
    await planned('omar', 'Omar', 'EXECUTED', 'FINISHED', { workflowVersion: OLD });

    const keys = [
      ...FIX_MANAGER_KEYS,
      'employee.record.view',
      'visit.joint.create',
      'portal.mobile.access',
      'gps.live.view',
    ];
    const own = ['portal.org.access', 'portal.mobile.access', 'visit.record.view', 'plan.record.view'];
    own.push('att.record.view', 'att.record.mark');
    // people in the field: `team_live` of a whole organization counts only those who mark attendance
    for (const who of ['Tina', 'Uma', 'Omar']) await grantFix(h, o.f, o.p[who]!, [{ scope: 'OWN', keys: own }]);
    const mobile = ['9000007901', '9000007902'];
    const id = await addFixViewer(h, o.f, {
      ...{ name: 'Manager', mobile: mobile[0]!, places: [['ORG_REPORTING', o.n.Region!]] },
      grants: [{ scope: 'REPORTING_SUBTREE', keys }],
    });
    await h.owner.user.updateMany({ where: { id: { in: [o.p.Tina!, o.p.Uma!] } }, data: { reportsToUserId: id } });
    await addFixViewer(h, o.f, {
      ...{ name: 'Head', mobile: mobile[1]!, places: [] },
      grants: [{ scope: 'ORG', keys: [...keys, 'dashboard.org.view'] }],
    });
    await o.start();
    manager = await webLogin(h, o.f.T.code, mobile[0]!, DEMO_PASSWORD);
    head = await webLogin(h, o.f.T.code, mobile[1]!, DEMO_PASSWORD);
    tina = await webLogin(h, o.f.T.code, '9000008800', DEMO_PASSWORD);
    await h.app
      .get(InsightsFactsJob)
      .runTenant(tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks'] });
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const TINA: Counts = { planned: 5, done: 2, plannedDone: 1, unplannedDone: 1, missed: 1 };
  const REGION: Counts = { planned: 7, done: 3, plannedDone: 2, unplannedDone: 1, missed: 2 };

  it('a person: figure = card = page = live team', async () => {
    const userId = o.p.Tina!;
    expect(await figure(manager, { kind: 'USER', id: userId })).toEqual(TINA);
    expect(await card(manager, 'MANAGER', 'visits_today', { userId })).toEqual(TINA);
    const { byUser } = await page(manager);
    expect(counted(byUser.find((x) => x.userId === userId)!)).toEqual(TINA);
    const { people } = await get<{ people: { userId: string; visits: Counts }[] }>(manager, '/admin/team/live');
    expect(pick(people.find((x) => x.userId === userId)!.visits)).toEqual(TINA);
    expect(await card(tina, 'EMPLOYEE', 'my_visits')).toEqual(TINA);
    expect(await card(tina, 'EMPLOYEE', 'my_beat_today')).toEqual(TINA);
  });

  it('a team: figure = card = page = live team', async () => {
    const nodeId = o.n.Region!;
    expect(await figure(manager, { kind: 'NODE', id: nodeId })).toEqual(REGION);
    expect(await card(manager, 'MANAGER', 'visits_today')).toEqual(REGION);
    expect(await card(manager, 'MANAGER', 'team_live')).toEqual(REGION);
    expect(counted(await page(manager))).toEqual(REGION);
    expect(counted(await page(head, { nodeId }))).toEqual(REGION);
  });

  it('the organization: figure = card = page = live team', async () => {
    const all = await figure(head, { kind: 'ORG' });
    expect(all.planned).toBeGreaterThanOrEqual(8);
    expect(await card(head, 'MANAGER', 'visits_today')).toEqual(all);
    expect(await card(head, 'BUSINESS_HEAD', 'team_live')).toEqual(all);
    expect(counted(await page(head))).toEqual(all);
  });

  it('the page shows the rejected ones as rejected and lists the moved one outside the count', async () => {
    const p = await page(manager);
    expect(p).toMatchObject({ rejected: 1, unplanned: 1, inProgress: 1, pending: 2 });
    // one line per meaning of a code, with the words of the version that means it
    expect(p.byStatus.filter((x) => x.status === 'COMPLETED').map((x) => [x.category, x.count])).toEqual(
      expect.arrayContaining([
        ['DONE', 3],
        ['CANCELLED', 1],
      ]),
    );
    expect(p.byStatus.find((x) => x.status === 'FINISHED')).toMatchObject({
      ...{ category: 'DONE', count: 1, labels: { en: 'Old FINISHED' } },
    });
    const list = async (q: Record<string, string> = {}) => {
      const r = await h
        .http()
        .get('/api/v1/admin/visits')
        .query({ date: FIX.today, pageSize: '100', ...q })
        .set(manager.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data as Row[];
    };
    const rows = await list();
    expect(rows.filter((x) => x.moved).map((x) => x.id)).toEqual([v.moved]);
    expect(rows.find((x) => x.id === v.old)).toMatchObject({ status: 'FINISHED', statusCategory: 'DONE' });
    expect(rows.find((x) => x.id === v.rejected)!.flags).toContain('UNPLANNED_REJECTED');
    const done = (await list({ category: 'DONE' })).map((x) => x.id);
    expect(done).toContain(v.old);
    expect(done).not.toContain(v.oldOff);
  });

  it('a day of a colleague on the phone: joining goes by the version of the visit', async () => {
    const phone = await login(h, o.f.T.code, '9000007901');
    const d = await h.http().get(`/api/v1/mobile/team/members/${o.p.Tina!}/day`).set(phone.headers);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    const visits = d.body.data.visits as { visitId: string; joinable: boolean }[];
    const joinable = visits.filter((x) => x.joinable).map((x) => x.visitId);
    expect(joinable.sort()).toEqual([v.open!, v.oldOpen!, v.oldActive!].sort());
  });

  it('the live map counts as the page', async () => {
    const people = await get<{ userId: string; visits: Counts; currentVisit: { visitId: string } | null }[]>(
      manager,
      '/admin/tracking/live',
    );
    const x = people.find((p) => p.userId === o.p.Tina!)!;
    expect(x.visits).toEqual({ planned: 5, done: 2, plannedDone: 1, unplannedDone: 1 });
    expect(x.currentVisit?.visitId).toBe(v.oldActive);
  });

  it('the attendance day of the web counts as the page', async () => {
    const day = await h.owner.attendanceDay.create({
      data: { id: randomUUID(), tenantId: o.tenantId, userId: o.p.Tina!, date: D(FIX.today) },
    });
    const d = await get<{ visits: object }>(manager, `/admin/attendance/days/${day.id}`);
    expect(d.visits).toEqual({ planned: 5, completed: 2, plannedDone: 1, unplannedDone: 1 });
  });

  it('the summary of the day on the phone counts as the figures; missed is not every cancelled visit', async () => {
    await h.owner.visit.update({ where: { id: v.old! }, data: { productive: true } });
    const phone = await login(h, o.f.T.code, '9000008800');
    const d = await get<{ visits: object }>(phone, '/mobile/attendance/day-summary');
    expect(d.visits).toEqual({
      ...{ planned: 5, completed: 2, plannedDone: 1, unplannedDone: 1, missed: 1 },
      ...{ pending: 3, unplanned: 1, productive: 1 },
    });
  });

  it('the cards of open work find an open visit of an older version', async () => {
    const data = async (widgetKey: string) => {
      const w = await h.owner.dashboardWidget.findFirstOrThrow({
        where: { tenantId: o.tenantId, widgetKey, template: { key: 'EMPLOYEE' } },
      });
      const r = await h.http().post(`/api/v1/dashboards/widgets/${w.id}/data`).set(tina.headers).send({}).expect(200);
      return r.body.data.data as Record<string, unknown>;
    };
    expect(await data('my_beat_today')).toMatchObject({ next: { visitId: v.oldOpen } });
    expect(await data('my_pending_work')).toMatchObject({ visitsPending: 2 });
  });

  it('the pull says what the state of each visit means in its own version', async () => {
    const phone = await login(h, o.f.T.code, '9000008800');
    const r = await get<{ changes: { id: string; record: { status: string; statusCategory?: string } }[] }>(
      phone,
      '/mobile/sync/pull',
      { dataset: 'visits' },
    );
    const of = (name: string) => r.changes.find((c) => c.id === v[name])!.record;
    expect(of('oldOpen')).toMatchObject({ status: 'WAITING', statusCategory: 'OPEN' });
    expect(of('oldActive')).toMatchObject({ status: 'ON_SITE', statusCategory: 'IN_PROGRESS' });
    expect(of('oldOff')).toMatchObject({ status: 'COMPLETED', statusCategory: 'CANCELLED' });
    expect(of('unplanned')).toMatchObject({ status: 'COMPLETED', statusCategory: 'DONE' });
  });
});
