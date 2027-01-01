import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import type { StepRound } from '../../src/jobs/tenant-steps.job.js';
import { TargetShortfall } from '../../src/insights/shortfall.js';
import { ROLE_TEMPLATES } from '../../prisma/seed-rbac.js';
import { TargetFigures } from '../../src/planning/target-figures.js';
import { addFixViewer, buildKpiFix, FIX, FIX_MANAGER_KEYS, type KpiFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  type WebSession,
  webLogin,
} from '../support/harness.js';

const D = (day: string) => new Date(`${day}T00:00:00.000Z`);
const KM = 'distance_travelled';

/**
 * Target shortfall notices (PHASE11_CONTRACT §8.6, B10): the step `shortfall` of insights.facts at 08:00, KPI-FIX week
 * 2027-01-04 to 2027-01-10. Node GS with P, R, S (owners of shares), M (their manager, team scope, positions of the
 * team), N (team scope, positions only of their own), Q at South (manager N), L who left.
 *   distance (km): P 30 of 100, R 16 of 100 (R's role: notices off), Q 0 of 100, L 0 of 100, S 70 of 100;
 *   GS 116 of 500
 * Tuesday: one working day of six is over: nothing. Friday: four are over (67 %), the rule is "below elapsed − 20":
 * 30 %, 16 %, 0 % and 23 % are behind, 70 % is not.
 */
describeDb('Phase 11 B10 — target shortfall notices (§8.6)', () => {
  let h: Harness;
  let f: KpiFix;
  let gs = '';
  const ids: Record<string, string> = {};

  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession) =>
    h
      .http()
      [m](`/api/v1${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const look = (day: string, hhmm = '08:00') =>
    h.app.get(InsightsFactsJob).runTenant(f.tenantId, { day, hhmm, now: new Date(FIX.now), only: ['shortfall'] });
  const notices = async () =>
    (
      await h.owner.targetShortfallNotice.findMany({
        where: { tenantId: f.tenantId },
        orderBy: [{ recipientUserId: 'asc' }, { typeCode: 'asc' }, { subjectId: 'asc' }],
      })
    ).map((n) => `${name(n.recipientUserId)}:${n.typeCode === 'SKM' ? 'km' : n.typeCode}:${name(n.subjectId)}`);
  const name = (id: string) => Object.entries(ids).find(([, v]) => v === id)?.[0] ?? (id === gs ? 'GS' : id);

  beforeAll(async () => {
    h = await createHarness();
    f = await buildKpiFix(
      h,
      'KSF',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, m, path, body) => send(m, path, body, s),
    );
    const { tenantId } = f;
    const o = h.owner;
    const r = await send(
      'post',
      '/admin/hierarchy/nodes',
      { treeKey: 'ORG_REPORTING', parentId: f.nodes.root, code: 'GS', name: 'GS', reason: 'test' },
      f.session,
    );
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    gs = r.body.data.id as string;
    await o.$executeRaw`UPDATE hierarchy_closure_history SET valid_from = '2026-11-01' WHERE tenant_id = ${tenantId}::uuid`;

    const own = {
      scope: 'OWN' as const,
      keys: ['portal.org.access', 'target.record.view', 'visit.record.view', 'gps.timeline.view'],
    };
    const at = (node: string): [string, string, string] => ['ORG_REPORTING', node, '2026-11-01'];
    const standard = (key: string) => {
      const t = ROLE_TEMPLATES.find((x) => x.key === key)!;
      expect(t.permissionKeys).not.toContain('target.record.view');
      return { scope: t.dataScope as 'OWN', keys: [...t.permissionKeys] };
    };
    const noGps = FIX_MANAGER_KEYS.filter((k) => k !== 'gps.timeline.view');
    const people: [string, Parameters<typeof addFixViewer>[2]][] = [
      [
        'M',
        {
          name: 'Short M',
          mobile: '9000077001',
          places: [at(gs)],
          grants: [{ scope: 'REPORTING_SUBTREE', keys: FIX_MANAGER_KEYS }],
        },
      ],
      [
        'N',
        {
          name: 'Short N',
          mobile: '9000077002',
          places: [at(gs)],
          grants: [
            { scope: 'REPORTING_SUBTREE', keys: noGps },
            { scope: 'OWN', keys: ['gps.timeline.view'] },
          ],
        },
      ],
      ['P', { name: 'Short P', mobile: '9000077003', places: [at(gs)], grants: [own] }],
      ['R', { name: 'Short R', mobile: '9000077004', places: [at(gs)], grants: [own] }],
      ['Q', { name: 'Short Q', mobile: '9000077005', places: [at(f.nodes.south)], grants: [own] }],
      ['L', { name: 'Short L', mobile: '9000077006', places: [at(gs)], grants: [own] }],
      ['S', { name: 'Short S', mobile: '9000077007', places: [at(gs)], grants: [own] }],
      // the standard roles as the platform gives them: neither has the key that shows targets
      ['T', { name: 'Short T', mobile: '9000077008', places: [at(gs)], grants: [standard('FIELD_EMPLOYEE')] }],
      ['U', { name: 'Short U', mobile: '9000077009', places: [at(gs)], grants: [standard('TEAM_LEADER')] }],
    ];
    for (const [k, v] of people) ids[k] = await addFixViewer(h, f, v);
    const boss = (u: string, m: string) => o.user.update({ where: { id: ids[u] }, data: { reportsToUserId: ids[m] } });
    await boss('P', 'M');
    await boss('R', 'M');
    await boss('L', 'M');
    await boss('S', 'M');
    await boss('T', 'M');
    await boss('U', 'M');
    await boss('Q', 'N');
    await o.user.update({ where: { id: ids.L }, data: { status: 'INACTIVE' } });
    // R's role says: no shortfall notices (role layer of the Policy Center)
    const rRole = await o.userRole.findFirstOrThrow({ where: { userId: ids.R } });
    await o.rolePolicyOverride.create({
      data: { tenantId, roleId: rRole.roleId, policy: { targets: { shortfallNotify: false } } },
    });

    // targets of the week: a distance for the node GS and shares of it for P, R, Q, L, S
    const list = await o.masterList.findFirstOrThrow({ where: { tenantId, key: 'target_type' } });
    await o.masterValue.create({
      data: {
        tenantId,
        listId: list.id,
        code: 'SKM',
        labels: { en: 'Distance', hi: 'दूरी', mr: 'अंतर' },
        // P11-B191: typed as metres; the KPI counts km, so every place shows km (the stored text stays)
        metadata: { kpiKey: KM, unit: 'M' },
      },
    });
    const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key: 'target', isPublished: true } });
    const target = async (typeCode: string, value: number, shares: [string, number][]) => {
      const t = await o.target.create({
        data: {
          tenantId,
          periodId: f.periods.week,
          nodeId: gs,
          typeCode,
          value,
          status: 'PUBLISHED',
          publishedAt: D('2027-01-02'),
          workflowVersion: w.version,
        },
      });
      for (const [userId, v] of shares)
        await o.targetAllocation.create({ data: { tenantId, targetId: t.id, userId, value: v } });
    };
    await target('SKM', 500, [
      [ids.P!, 100],
      [ids.R!, 100],
      [ids.Q!, 100],
      [ids.L!, 100],
      [ids.S!, 100],
    ]);

    // the facts of the week, written as the facts job would (one LIVE row per person and day)
    const fact = (user: string, day: string, set: { distanceKm: number }) => {
      const key = { tenantId, userId: ids[user]!, date: D(day), edition: 'LIVE' };
      return o.kpiDailyFact.upsert({
        where: { date_tenantId_userId_edition: key },
        create: { ...key, orgNodeId: gs, ...set },
        update: { orgNodeId: gs, ...set },
      });
    };
    await fact('P', '2027-01-04', { distanceKm: 30 });
    await fact('R', '2027-01-04', { distanceKm: 16 });
    // S is on track: 70 of 100 with 67 % of the week over
    await fact('S', '2027-01-05', { distanceKm: 70 });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIX.now));
    await h.app
      .get(InsightsFactsJob)
      .runTenant(tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('before 08:00 and on Tuesday nothing; on Friday each recipient once, with their own figure and policy', async () => {
    await h.owner.locationAccessAudit.deleteMany({ where: { tenantId: f.tenantId } });
    await look('2027-01-08', '07:59');
    expect(await notices()).toEqual([]);
    await look('2027-01-05');
    expect(await notices()).toEqual([]);

    await look('2027-01-08');
    expect((await notices()).sort()).toEqual(
      [
        // M: the shares of P and R (R's own policy is no reason to keep it from M) and the node GS
        'M:km:P',
        'M:km:R',
        'M:km:GS',
        // P and Q: their own share; not the node (not open to them)
        'P:km:P',
        'Q:km:Q',
        // N: Q's manager does not see South; for GS people are left out of N's figure (positions of their own only)
        // R: notices off by the role; L has left (and is no reason to tell M); S is on track, nobody hears of S
      ].sort(),
    );
    const rows = await h.owner.outboxEvent.findMany({
      where: { tenantId: f.tenantId, aggregateType: 'target_shortfall' },
    });
    expect(rows).toHaveLength(5);
    // the manager is told whose figure it is; the owner's own notice names nobody
    const data = (who: string, subject: string) =>
      (
        rows.find((x) => {
          const pl = x.payload as { recipients: string[]; link: { params: { subjectId: string } } };
          return pl.recipients[0] === ids[who] && pl.link.params.subjectId === subject;
        })!.payload as { data: Record<string, unknown> }
      ).data;
    expect(data('M', ids.P!)).toMatchObject({ name: 'Short P' });
    expect(data('M', gs)).toMatchObject({ name: 'GS' });
    expect(data('P', ids.P!)).not.toHaveProperty('name');
    // the access log: the manager's notices that show other people's distance, nothing for one's own, nothing more
    const log = async () =>
      (await h.owner.locationAccessAudit.findMany({ where: { tenantId: f.tenantId }, orderBy: { at: 'asc' } })).map(
        (r) => `${name(r.actorUserId)} ${r.kind} ${r.subjectUserId ? name(r.subjectUserId) : 'people'}`,
      );
    // (S is on track: read, not shown, so not logged; the node's total of several people names nobody, as on a screen)
    expect((await log()).sort()).toEqual(['M DISTANCE_VIEW P', 'M DISTANCE_VIEW R']);
    expect((await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: f.tenantId } })).shortfallDay).toEqual(
      D('2027-01-08'),
    );
    const mine = rows.find((x) => (x.payload as { recipients: string[] }).recipients[0] === ids.P)!.payload;
    // the figures of the notice are those of the person's own screen
    const p = await webLogin(h, f.T.code, '9000077003', DEMO_PASSWORD);
    const screen = await h
      .http()
      .get(`/api/v1/admin/targets/achievement?periodId=${f.periods.week}&periodKind=WEEK&userId=${ids.P}`)
      .set(p.headers);
    expect(screen.status, JSON.stringify(screen.body)).toBe(200);
    const item = (
      screen.body.data as { items: { typeCode: string; actual: number; target: number; type: { unit: string } }[] }
    ).items.find((i) => i.typeCode === 'SKM')!;
    expect([item.actual, item.target]).toEqual([30, 100]);
    // P11-B191: the unit of the KPI behind the type, not the typed "M" — on the screen and on the card
    expect(item.type.unit).toBe('DISTANCE');
    const card = await h
      .http()
      .post('/api/v1/kpis/values')
      .set(p.headers)
      .send({
        codes: ['gap'],
        targetType: 'SKM',
        subject: { kind: 'USER', id: ids.P },
        period: { periodId: f.periods.week },
      });
    expect(card.status, JSON.stringify(card.body)).toBe(200);
    expect((card.body.data as { items: { unit: string }[] }).items.map((i) => i.unit)).toEqual(['DISTANCE']);
    // P11-B190: every language of the type and the figures with their unit, worded when the notice is written
    expect(mine).toMatchObject({
      templateKey: 'target.shortfall',
      recipients: [ids.P],
      data: {
        metric: { en: 'Distance', hi: 'दूरी', mr: 'अंतर' },
        achieved: { figure: 30, unit: 'DISTANCE', rounding: 'floor' },
        target: { figure: 100, unit: 'DISTANCE', rounding: 'ceil' },
      },
      link: { route: 'targets', params: { periodId: f.periods.week, subjectKind: 'USER', subjectId: ids.P } },
    });
  });

  it("the notice in each language: the organization's word for a target, km, and the figures as on the screen", async () => {
    // P11-B190: the organization calls a target "Goal"; the owner's notice is written in all its languages
    await h.owner.tenantTerminology.create({
      data: { tenantId: f.tenantId, key: 'target', labels: { en: 'Goal', hi: 'उद्देश्य', mr: 'उद्दिष्ट' } },
    });
    await h.app.get(OutboxDispatcher).drain(new Date(FIX.now), { tenantId: f.tenantId });
    const n = await h.owner.notification.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: ids.P, templateKey: 'target.shortfall' },
    });
    expect(n.titleLabels).toMatchObject({ en: 'Goal shortfall', hi: 'उद्देश्य: प्रगति कम', mr: 'उद्दिष्ट: प्रगती कमी' });
    expect(n.bodyLabels).toMatchObject({
      en: 'Distance: 30 km of 100 km so far',
      hi: 'दूरी: अब तक 100 कि.मी. में से 30 कि.मी.',
      mr: 'अंतर: आतापर्यंत 30 कि.मी., उद्दिष्ट 100 कि.मी.',
    });
  });

  it('once per target and period: the job again, the next day, and after a stop', async () => {
    const before = await notices();
    const logged = await h.owner.locationAccessAudit.count({ where: { tenantId: f.tenantId } });
    await look('2027-01-08');
    await h.owner.kpiFactState.update({ where: { tenantId: f.tenantId }, data: { shortfallDay: null } });
    await look('2027-01-08');
    await look('2027-01-09');
    expect(await notices()).toEqual(before);
    expect(
      await h.owner.outboxEvent.count({ where: { tenantId: f.tenantId, aggregateType: 'target_shortfall' } }),
    ).toBe(before.length);
    // a look that sends nothing writes nothing into the access log
    expect(await h.owner.locationAccessAudit.count({ where: { tenantId: f.tenantId } })).toBe(logged);
  });

  const reset = async () => {
    await h.owner.targetShortfallNotice.deleteMany({ where: { tenantId: f.tenantId } });
    await h.owner.outboxEvent.deleteMany({ where: { tenantId: f.tenantId, aggregateType: 'target_shortfall' } });
    await h.owner.kpiFactState.update({
      where: { tenantId: f.tenantId },
      data: { shortfallDay: null, shortfallAfter: null },
    });
  };

  it("one recipient's figure that fails stops nobody else's notice, and the look ends", async () => {
    await reset();
    const real = TargetFigures.prototype.read;
    const spy = vi.spyOn(TargetFigures.prototype, 'read').mockImplementation(function (this: TargetFigures, a) {
      if (a.auth.userId === ids.M) return Promise.reject(new Error('broken figure'));
      return real.call(this, a);
    });
    try {
      const r = await look('2027-01-08');
      // M is told of GS, P, R and S: four reads that fail
      expect(r).toMatchObject({ shortfallFailed: 4 });
      expect(r.stepsFailed).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect((await notices()).sort()).toEqual(['P:km:P', 'Q:km:Q']);
    expect((await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: f.tenantId } })).shortfallDay).toEqual(
      D('2027-01-08'),
    );
  });

  it('a busy database or a lost serialization: the recipient once more, then left out as any failure', async () => {
    await reset();
    const real = TargetFigures.prototype.read;
    const busy = () => Object.assign(new Error('Timed out fetching a new connection'), { code: 'P2024' });
    const serial = () => Object.assign(new Error('could not serialize access'), { code: '40001' });
    let calls = 0;
    // each of M's figures fails the first time (busy, then serialization in turn) and works the second
    let spy = vi.spyOn(TargetFigures.prototype, 'read').mockImplementation(function (this: TargetFigures, a) {
      if (a.auth.userId !== ids.M) return real.call(this, a);
      calls++;
      if (calls % 2) return Promise.reject(calls % 4 === 1 ? busy() : serial());
      return real.call(this, a);
    });
    try {
      const r = await look('2027-01-08');
      expect(r.shortfallFailed ?? 0).toBe(0);
      expect(calls).toBe(8);
    } finally {
      spy.mockRestore();
    }
    expect((await notices()).sort()).toEqual(['M:km:GS', 'M:km:P', 'M:km:R', 'P:km:P', 'Q:km:Q']);

    // busy every time: once more only, then left out; the look still ends
    await reset();
    calls = 0;
    spy = vi.spyOn(TargetFigures.prototype, 'read').mockImplementation(function (this: TargetFigures, a) {
      if (a.auth.userId !== ids.M) return real.call(this, a);
      calls++;
      return Promise.reject(busy());
    });
    try {
      const r = await look('2027-01-08');
      expect(r).toMatchObject({ shortfallFailed: 4 });
      expect(calls).toBe(8);
    } finally {
      spy.mockRestore();
    }
    expect((await notices()).sort()).toEqual(['P:km:P', 'Q:km:Q']);

    // a statement over its time would take as long again: not once more
    await reset();
    calls = 0;
    spy = vi.spyOn(TargetFigures.prototype, 'read').mockImplementation(function (this: TargetFigures, a) {
      if (a.auth.userId !== ids.M) return real.call(this, a);
      calls++;
      const over = 'canceling statement due to statement timeout';
      return Promise.reject(Object.assign(new Error(over), { code: '57014' }));
    });
    try {
      expect(await look('2027-01-08')).toMatchObject({ shortfallFailed: 4 });
      expect(calls).toBe(4);
    } finally {
      spy.mockRestore();
    }
    expect((await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: f.tenantId } })).shortfallDay).toEqual(
      D('2027-01-08'),
    );
  });

  it("on the recipient's own day off nothing goes out; their next working day sends it", async () => {
    await reset();
    // M's own calendar: Friday is the weekly off
    const o = h.owner;
    const cal = await o.calendar.create({
      data: { id: randomUUID(), tenantId: f.tenantId, code: 'SF-FRI', name: 'Friday off' },
    });
    await o.weeklyOff.create({ data: { tenantId: f.tenantId, calendarId: cal.id, weekday: 5 } });
    const link = await o.employeeCalendar.create({
      data: {
        id: randomUUID(),
        tenantId: f.tenantId,
        userId: ids.M!,
        calendarId: cal.id,
        effectiveFrom: D('2026-11-01'),
      },
    });
    try {
      await look('2027-01-08');
      expect((await notices()).sort()).toEqual(['P:km:P', 'Q:km:Q']);
      await look('2027-01-09');
      expect((await notices()).sort()).toEqual(['M:km:GS', 'M:km:P', 'M:km:R', 'P:km:P', 'Q:km:Q']);
    } finally {
      await o.employeeCalendar.delete({ where: { id: link.id } });
    }
  });

  it('the budget of a round: stopped between two recipients, the next round goes on there and sends each once', async () => {
    await reset();
    // a round whose budget other organizations spent: nothing is done, and the next round begins with this one
    const round: StepRound = { startedMs: performance.now() - 3_600_000, worked: true };
    const job = h.app.get(InsightsFactsJob);
    await job.runTenant(f.tenantId, {
      day: '2027-01-08',
      hhmm: '08:00',
      now: new Date(FIX.now),
      only: ['shortfall'],
      round,
    });
    expect(round).toMatchObject({ stoppedAt: f.tenantId, stoppedWorked: false });
    expect(await notices()).toEqual([]);
    const step = h.app.get(TargetShortfall);
    const budget = step.limits.budgetMs;
    step.limits.budgetMs = 0;
    try {
      // every round: the first recipient of the organization only (it always may), then the budget is spent; and one
      // subject at most (the budget is checked between two subjects too, after the first)
      for (let i = 0; i < 60; i++) {
        const r = await look('2027-01-08');
        expect(r.shortfallLooked ?? 0).toBeLessThanOrEqual(1);
        const s = await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: f.tenantId } });
        if (s.shortfallDay) break;
        expect(s.shortfallAfter).toMatch(/^2027-01-08\|.+#/);
      }
    } finally {
      step.limits.budgetMs = budget;
    }
    expect((await notices()).sort()).toEqual(['M:km:GS', 'M:km:P', 'M:km:R', 'P:km:P', 'Q:km:Q']);
    expect(
      await h.owner.outboxEvent.count({ where: { tenantId: f.tenantId, aggregateType: 'target_shortfall' } }),
    ).toBe(5);
  });

  it('lower is better (direction DOWN): nobody hears of a shortfall, neither far below the limit nor above it', async () => {
    const { tenantId } = f;
    const kpi = await h.owner.kpiDefinition.findFirstOrThrow({ where: { tenantId, code: KM } });
    const versions = await h.owner.kpiVersion.findMany({ where: { tenantId, kpiId: kpi.id } });
    const turn = async (direction: string) => {
      for (const v of versions)
        await h.owner
          .$executeRaw`UPDATE kpi_versions SET definition = definition || ${JSON.stringify({ direction })}::jsonb
                                   WHERE id = ${v.id}::uuid`;
    };
    const was = (versions[0]!.definition as { direction: string }).direction;
    expect(was).not.toBe('DOWN');
    await reset();
    await turn('DOWN');
    // R is above the limit now: 130 of 100
    const key = { tenantId, userId: ids.R!, date: D('2027-01-04'), edition: 'LIVE' };
    const at = { where: { date_tenantId_userId_edition: key } };
    await h.owner.kpiDailyFact.update({ ...at, data: { distanceKm: 130 } });
    try {
      // the day is done all the same
      await look('2027-01-08');
      expect(await notices()).toEqual([]);
      const s = await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId } });
      expect(s.shortfallDay).toEqual(D('2027-01-08'));
      // the other direction again: as before
      await turn(was);
      await h.owner.kpiDailyFact.update({ ...at, data: { distanceKm: 16 } });
      await reset();
      await look('2027-01-08');
      expect((await notices()).sort()).toEqual(['M:km:GS', 'M:km:P', 'M:km:R', 'P:km:P', 'Q:km:Q']);
    } finally {
      await turn(was);
      await h.owner.kpiDailyFact.update({ ...at, data: { distanceKm: 16 } });
    }
  });

  it("the unit of a type: the KPI's for km, minutes and percent; the typed text for an own formula (P11-B191)", async () => {
    const { tenantId } = f;
    const o = h.owner;
    const admin = await webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD);
    const own = async (code: string, unit: string, formula: object) => {
      const labels = { en: code, hi: code, mr: code };
      const r = await send('post', '/admin/kpi-definitions', { code, labels, unit, formula }, admin);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    };
    // minutes as they are; "hours" by a weight; metres by a scale
    await own('x_sf_minutes', 'DURATION', { kind: 'SUM', numerator: { worked_minutes: 1 } });
    await own('x_sf_hours', 'DURATION', { kind: 'SUM', numerator: { worked_minutes: 0.0167 } });
    await own('x_sf_metres', 'DISTANCE', { kind: 'SUM', numerator: { distance_km: 1 }, scale: 1000 });
    const list = await o.masterList.findFirstOrThrow({ where: { tenantId, key: 'target_type' } });
    const w = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key: 'target', isPublished: true } });
    for (const [code, kpiKey, unit] of [
      ['SMIN', 'x_sf_minutes', 'Hours'],
      ['SHRS', 'x_sf_hours', 'Hours'],
      ['SMTR', 'x_sf_metres', 'M'],
    ] as const) {
      await o.masterValue.create({
        data: { tenantId, listId: list.id, code, labels: { en: code }, metadata: { kpiKey, unit } },
      });
      await o.target.create({
        data: {
          tenantId,
          periodId: f.periods.week,
          nodeId: gs,
          typeCode: code,
          value: 10,
          status: 'PUBLISHED',
          publishedAt: D('2027-01-02'),
          workflowVersion: w.version,
        },
      });
    }
    const r = await h.http().get(`/api/v1/admin/targets?periodId=${f.periods.week}&nodeId=${gs}`).set(admin.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const units = Object.fromEntries(
      (r.body.data as { typeCode: string; type: { unit: string } }[]).map((t) => [t.typeCode, t.type.unit]),
    );
    expect(units).toEqual({ SKM: 'DISTANCE', SMIN: 'DURATION', SHRS: 'Hours', SMTR: 'M' });
    // the stored text is never changed
    const stored = await o.masterValue.findMany({
      where: { tenantId, listId: list.id, code: { in: ['SKM', 'SMIN'] } },
    });
    expect(stored.map((v) => (v.metadata as { unit: string }).unit).sort()).toEqual(['Hours', 'M']);
  });
});
