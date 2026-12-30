import { randomUUID } from 'node:crypto';
import { ExceptionsService } from '../../src/planning/exceptions.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { day, handoverFixture, shift } from '../support/handover.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

type Warning = { code: string; date: string; planned: number; max: number; customers: { id: string; name: string }[] };
type Answer = { status: number; body: { data?: unknown; error?: { code: string; details: unknown } } };

/**
 * P11-C75: moving visits into a week is never refused for the approved monthly commitment. The answer warns as a
 * submission does (EXCEEDS_PARENT), for every month concerned, and the history of the receiving week keeps it. The
 * weeks are looked up from the calendar, so the spec tests the same on every day of the year.
 */
describeDb('Phase 11 — visits moved into a week and the monthly commitments', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const fixture = async (code: string) => {
    const f = await handoverFixture(h, code, { customers: 12 });
    // everybody in the team of the commitment
    const { nodeId } = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { userId: f.first, treeKey: 'ORG_REPORTING', effectiveTo: null },
    });
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: { in: [f.taker, f.third] }, treeKey: 'ORG_REPORTING' },
      data: { nodeId },
    });
    // every day is a working day: the closure keeps the weekday, also on the last day of a week
    const { version } = (await f.get('/org-settings').expect(200)).body.data as { version: number };
    const web = await webLogin(h, f.A.code, f.A.adminEmail, DEMO_PASSWORD);
    await h
      .http()
      .patch('/api/v1/admin/org-settings')
      .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
      .send({ workingDays: [1, 2, 3, 4, 5, 6, 7], version, reason: 'Spec' })
      .expect(200);
    await h.owner.weeklyOff.deleteMany({ where: { tenantId: f.tenantId } });
    await h.owner.holiday.deleteMany({ where: { tenantId: f.tenantId } });
    return { ...f, nodeId };
  };
  type F = Awaited<ReturnType<typeof fixture>>;
  const first = (date: string) => `${date.slice(0, 7)}-01`;
  /** the next week with days in two months, not the first one: its Monday, and the first day of the second month */
  const across = (f: F) => {
    let mon = shift(f.mon, 7);
    while (mon.slice(0, 7) === shift(mon, 6).slice(0, 7)) mon = shift(mon, 7);
    return { mon, second: first(shift(mon, 6)) };
  };
  /** two weeks after each other, both inside one month */
  const inside = (f: F) => {
    let mon = f.mon;
    while (mon.slice(0, 7) !== shift(mon, 13).slice(0, 7)) mon = shift(mon, 7);
    return { mon, next: shift(mon, 7) };
  };
  const commitment = async (f: F, date: string, value: number, state = f.planLive) => {
    const from = first(date);
    const to = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7), 0));
    const at = { tenantId: f.tenantId, kind: 'MONTH', startDate: day(from) };
    const period =
      (await h.owner.planningPeriod.findFirst({ where: at })) ??
      (await h.owner.planningPeriod.create({ data: { ...at, endDate: to } }));
    const plan = await h.owner.plan.create({
      data: { tenantId: f.tenantId, periodId: period.id, kind: 'MONTH', nodeId: f.nodeId, ...state },
    });
    await h.owner.planItem.create({
      data: { tenantId: f.tenantId, planId: plan.id, itemType: 'COMMITMENT', metricCode: 'VISIT', value },
    });
  };
  /** a week with one planned visit per date; customers from `k` on */
  const week = async (f: F, owner: string, mon: string, dates: string[], k: number, state = f.planLive) => {
    const id = await f.plan(owner, 'WEEK', mon, state);
    const items: string[] = [];
    for (const [i, date] of dates.entries())
      items.push(
        (
          await h.owner.planItem.create({
            data: {
              tenantId: f.tenantId,
              planId: id,
              userId: owner,
              date: day(date),
              itemType: 'VISIT',
              state: 'PLANNED',
              customerId: f.customers[k + i]!,
              createdBy: owner,
            },
          })
        ).id,
      );
    return { id, items };
  };
  const move = async (f: F, planId: string, itemIds: string[], to: object): Promise<Answer> => {
    const { version } = await h.owner.plan.findUniqueOrThrow({ where: { id: planId } });
    return f.post(`/plans/${planId}/items/move`, { version, itemIds, reason: 'Help', ...to });
  };
  const exception = (f: F, planItemId: string, date: string, k: number) =>
    h.owner.exceptionEvent.create({
      data: {
        tenantId: f.tenantId,
        kind: 'PENDING',
        userId: f.first,
        customerId: f.customers[k]!,
        planItemId,
        date: day(date),
        source: 'JOB',
      },
    });
  const short = (list: Warning[] | undefined) => (list ?? []).map((w) => [w.code, w.date, w.planned, w.max]);
  const moved = (f: F, list: Warning[] | undefined) =>
    (list ?? []).map((w) => w.customers.map((c) => f.customers.indexOf(c.id)).sort((a, b) => a - b));
  /** the warnings of the week's history, through the API, oldest first; the rows without one are left out */
  const history = async (f: F, planId: string, action = 'EXCEPTION_ACTION') => {
    const rows = (await f.get(`/plans/${planId}/versions`).expect(200)).body.data as {
      version: number;
      action: string;
      warnings?: Warning[];
    }[];
    return rows
      .filter((r) => r.action === action && r.warnings?.length)
      .sort((a, b) => a.version - b.version)
      .map((r) => short(r.warnings));
  };
  const ok = <X>(r: Answer) => {
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    return r.body.data as X;
  };
  type Moved = { moved: { status: string; id: string }[]; warnings: Warning[] };

  it('rescheduling into an approved week: done, the answer and the history of that week name the month', async () => {
    const f = await fixture('MCA');
    const { mon, next } = inside(f);
    await commitment(f, mon, 4);
    const from = await week(f, f.first, mon, [mon, mon, mon], 0);
    const to = await week(f, f.first, next, [next], 5);
    // four visits in the month before and after: as committed
    const a = ok<Moved>(await move(f, from.id, [from.items[0]!], { action: 'RESCHEDULE', date: next }));
    expect(a.moved.map((m) => m.status)).toEqual(['ACTIONED']);
    expect(a.warnings).toEqual([]);
    expect(await history(f, to.id)).toEqual([]);
    // approved in the meantime beyond the commitment: every further move warns, none is refused
    await week(f, f.third, next, [next, next], 6);
    const b = ok<Moved>(await move(f, from.id, from.items.slice(1), { action: 'RESCHEDULE', date: next }));
    expect(b.moved.map((m) => m.status)).toEqual(['ACTIONED', 'ACTIONED']);
    expect(short(b.warnings)).toEqual([['EXCEEDS_PARENT', first(next), 6, 4]]);
    expect(moved(f, b.warnings)).toEqual([[1, 2]]);
    expect(b.warnings[0]!.customers.map((c) => c.name)).toEqual(['Customer 1', 'Customer 2']);
    const line = [['EXCEEDS_PARENT', first(next), 6, 4]];
    // counted once, after the last of them
    expect(await history(f, to.id)).toEqual([line]);
  });

  it('reassigning inside the team counts the visit once, and a draft week counts as it is', async () => {
    const f = await fixture('MCB');
    const { mon } = inside(f);
    await commitment(f, mon, 1);
    const from = await week(f, f.first, mon, [mon, mon], 0);
    const to = await week(f, f.taker, mon, [mon], 5, f.planDraft);
    // the colleague's draft counts now that it gets work: 1 left + 1 there + 1 moved
    const r = ok<Moved>(await move(f, from.id, [from.items[0]!], { action: 'REASSIGN', userId: f.taker }));
    expect(short(r.warnings)).toEqual([['EXCEEDS_PARENT', first(mon), 3, 1]]);
    expect(moved(f, r.warnings)).toEqual([[0]]);
    expect(await history(f, to.id)).toEqual([[['EXCEEDS_PARENT', first(mon), 3, 1]]]);
    // a colleague without a week there: the work waits, no week holds more than before
    const w = ok<Moved>(await move(f, from.id, [from.items[1]!], { action: 'REASSIGN', userId: f.third }));
    expect(w.warnings).toEqual([]);
  });

  it('inside one week only the month that gets more is named', async () => {
    const f = await fixture('MCC');
    const { mon, second } = across(f);
    await commitment(f, mon, 0);
    await commitment(f, second, 0);
    const w = await week(f, f.first, mon, [mon, mon], 0);
    // the same month: nothing is added to it, though it is beyond its commitment
    const later = shift(mon, 1).slice(0, 7) === mon.slice(0, 7) ? shift(mon, 1) : mon;
    const same = ok<Moved>(await move(f, w.id, [w.items[0]!], { action: 'RESCHEDULE', date: later }));
    expect(same.warnings).toEqual([]);
    const other = ok<Moved>(await move(f, w.id, [w.items[1]!], { action: 'RESCHEDULE', date: second }));
    expect(short(other.warnings)).toEqual([['EXCEEDS_PARENT', second, 1, 0]]);
    expect(await history(f, w.id)).toEqual([[['EXCEEDS_PARENT', second, 1, 0]]]);
  });

  it('a hand-over into a week in two months warns for both, in the preview, the answer and the history', async () => {
    const f = await fixture('MCD');
    const { mon, second } = across(f);
    await commitment(f, mon, 1);
    await commitment(f, second, 1);
    // a commitment nobody approved limits nothing
    await commitment(f, second, 0, f.planDraft);
    const from = await f.plan(f.first, 'WEEK', mon);
    for (const [k, date] of [mon, mon, second, second, second].entries())
      await f.work(from, f.first, date, f.customers[k]!);
    const to = await week(f, f.taker, mon, [], 0);
    const param = (code: string, date: string, planned: number, max: number) => ({
      code,
      params: { group: 'visits', toUserId: f.taker, date, planned, max },
    });
    const expected = [param('EXCEEDS_PARENT', first(mon), 2, 1), param('EXCEEDS_PARENT', second, 3, 1)];
    type Out = { warnings: { code: string }[] };
    const commitments = (r: Out) => r.warnings.filter((w) => w.code === 'EXCEEDS_PARENT');
    expect(commitments(ok<Out>(await f.handOver(f.first, f.taker, '/preview')))).toEqual(expected);
    expect(await history(f, to.id)).toEqual([]);
    expect(commitments(ok<Out>(await f.handOver(f.first, f.taker)))).toEqual(expected);
    expect(await history(f, to.id)).toEqual([
      [
        ['EXCEEDS_PARENT', first(mon), 2, 1],
        ['EXCEEDS_PARENT', second, 3, 1],
      ],
    ]);
  });

  it('an exception, one or several: each answer has its own warning', async () => {
    const f = await fixture('MCE');
    const { mon, next } = inside(f);
    await commitment(f, mon, 2);
    const from = await week(f, f.first, mon, [mon, mon, mon], 0);
    const to = await week(f, f.first, next, [], 0);
    const [a, b, c] = await Promise.all(from.items.map((id, k) => exception(f, id, mon, k)));
    const one = ok<{ status: string; warnings: Warning[] }>(
      await f.post(`/exceptions/${a!.id}/actions`, { action: 'CARRY_FORWARD', date: next, version: a!.version }),
    );
    expect([one.status, short(one.warnings)]).toEqual(['ACTIONED', [['EXCEEDS_PARENT', first(next), 3, 2]]]);
    // the action keeps it too
    const [act] = await h.owner.exceptionAction.findMany({ where: { exceptionId: a!.id } });
    expect(short((act!.params as { warnings?: Warning[] }).warnings)).toEqual(short(one.warnings));
    const list = ok<{ ok: boolean; warnings?: Warning[] }[]>(
      await f.post('/exceptions/bulk-actions', {
        action: 'CARRY_FORWARD',
        date: next,
        items: [
          { id: b!.id, version: b!.version },
          { id: c!.id, version: c!.version + 1 },
        ],
      }),
    );
    expect(list.map((x) => x.ok)).toEqual([true, false]);
    expect(list.map((x) => moved(f, x.warnings))).toEqual([[[1]], []]);
    expect(await history(f, to.id)).toHaveLength(2);
    // read again later: the warning belongs to the action, not to the exception
    const again = ok<{ warnings?: unknown }>(await f.get(`/exceptions/${a!.id}`));
    expect(again.warnings).toBeUndefined();
  });

  it('a move that waited for approval: nobody gets an answer, the history has the warning', async () => {
    const f = await fixture('MCF');
    const { mon } = inside(f);
    await commitment(f, mon, 0);
    const from = await week(f, f.first, mon, [mon], 0);
    const to = await week(f, f.taker, mon, [], 0);
    const definition = {
      triggerActions: ['reassign'],
      steps: [{ route: { type: 'USERS', userIds: [f.A.managerId] }, mode: 'ANY', slaHours: 2 }],
    };
    const labels = { en: 'R', hi: 'R', mr: 'R' };
    await f
      .post('/studio/approval-rules', { key: 'mv', labels, entityKey: 'carry_forward', definition, reason: 't' })
      .expect(201);
    await f.post('/studio/approval-rules/mv/publish', { version: 1, reason: 'go' }).expect(201);
    const r = ok<Moved>(await move(f, from.id, from.items, { action: 'REASSIGN', userId: f.taker }));
    expect([r.moved.map((m) => m.status), r.warnings]).toEqual([['OPEN'], []]);
    const request = await h.owner.approvalRequest.findFirstOrThrow({
      where: { tenantId: f.tenantId, status: 'PENDING', entityKey: 'carry_forward' },
    });
    const web = await webLogin(h, f.A.code, '9876543211');
    await h
      .http()
      .post(`/api/v1/approvals/requests/${request.id}/actions`)
      .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
      .send({ action: 'APPROVE', operationId: randomUUID(), version: request.version })
      .expect(201);
    expect(await history(f, to.id)).toEqual([[['EXCEEDS_PARENT', first(mon), 1, 0]]]);
  });

  it('a week that is over takes nothing in: the work waits, without a warning', async () => {
    const f = await fixture('MCH');
    const { mon, next } = inside(f);
    await commitment(f, mon, 0);
    const from = await week(f, f.first, mon, [mon], 0);
    const to = await week(f, f.first, next, [next], 5, await f.wf('plan', 'DONE'));
    const { periodId, version } = await h.owner.plan.findUniqueOrThrow({ where: { id: to.id } });
    await h.owner.planningPeriod.update({ where: { id: periodId }, data: { status: 'CLOSED', closedAt: new Date() } });
    const r = ok<Moved>(await move(f, from.id, from.items, { action: 'RESCHEDULE', date: next }));
    expect(short(r.warnings)).toEqual([]);
    expect(await h.owner.plan.findUniqueOrThrow({ where: { id: to.id } })).toMatchObject({ version });
    expect(await h.owner.planItem.count({ where: { planId: to.id } })).toBe(1);
    expect(await h.owner.carryForwardRecord.findMany({ where: { tenantId: f.tenantId } })).toEqual([
      expect.objectContaining({ toItemId: null, closedAt: null, newDate: day(next) }),
    ]);
  });

  it('a week that waits for approval still waits for it after the move, and only the approver ends that', async () => {
    const f = await fixture('MCI');
    const { mon, next } = inside(f);
    const from = await week(f, f.first, mon, [mon], 0);
    const to = await week(f, f.first, next, [next], 5, f.planDraft);
    const at = async () => h.owner.plan.findUniqueOrThrow({ where: { id: to.id } });
    ok(await f.post(`/plans/${to.id}/transitions`, { version: (await at()).version, action: 'submit' }));
    const before = await at();
    expect(before.approvalRequestId).not.toBeNull();
    await commitment(f, mon, 0);
    const r = ok<Moved>(await move(f, from.id, from.items, { action: 'RESCHEDULE', date: next }));
    expect(await at()).toMatchObject({ status: before.status, approvalRequestId: before.approvalRequestId });
    const request = () => h.owner.approvalRequest.findUniqueOrThrow({ where: { id: before.approvalRequestId! } });
    expect((await request()).status).toBe('PENDING');
    expect(short(r.warnings)).toEqual([['EXCEEDS_PARENT', first(next), 2, 0]]);
    expect(await history(f, to.id)).toEqual([[['EXCEEDS_PARENT', first(next), 2, 0]]]);
  });

  it('the week closure carries everything and writes the warning into each week it concerns', async () => {
    const f = await fixture('MCG');
    const { mon, second } = across(f);
    const before = shift(mon, -7);
    await commitment(f, second, 1);
    const last = shift(mon, 6);
    // carried by seven days: two visits of the first and one of the taker into the second month, one before it
    await week(f, f.first, before, [before, shift(last, -7), shift(last, -7)], 0);
    await week(f, f.taker, before, [shift(last, -7)], 4);
    await week(f, f.third, before, [before], 6);
    const a = await week(f, f.first, mon, [], 0);
    const b = await week(f, f.taker, mon, [], 0);
    const c = await week(f, f.third, mon, [], 0);
    const done = await h.app.get(PrismaService).withTenant(
      f.tenantId,
      async (tx) => {
        const s = h.app.get(ExceptionsService);
        await s.flagPendingBulk(tx, f.tenantId, before, shift(before, 6));
        return s.carryForwardBulk(tx, f.tenantId, before, shift(before, 6), null, 7, before);
      },
      { timeoutMs: 60_000 },
    );
    expect(done).toMatchObject({ carried: 5, overCommitment: 2 });
    const line = [['EXCEEDS_PARENT', second, 3, 1]];
    expect(await history(f, a.id, 'CARRY_FORWARD_IN')).toEqual([line]);
    expect(await history(f, b.id, 'CARRY_FORWARD_IN')).toEqual([line]);
    expect(await history(f, c.id, 'CARRY_FORWARD_IN')).toEqual([]);
  });
});
