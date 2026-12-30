import { day, type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness } from '../support/harness.js';

type Answer = { status: number; body: { data?: unknown; error?: { code: string; details: unknown } } };

/**
 * A week that lies in two months is held against the approved monthly commitment of both. The weeks are looked up from
 * the calendar, so the spec tests the same on every day of the year.
 */
describeDb('Phase 8 — a week in two months and the monthly commitments', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  /** The next week with days in two months (`year`: in two years): its Monday and the first day of the second month. */
  const across = (f: HandoverFixture, year = false) => {
    const len = year ? 4 : 7;
    let mon = f.mon;
    while (mon.slice(0, len) === shift(mon, 6).slice(0, len)) mon = shift(mon, 7);
    return { mon, second: `${shift(mon, 6).slice(0, 7)}-01` };
  };
  /** nobody has to approve a change: it is applied at once */
  const fixture = async (code: string) => {
    const f = await handoverFixture(h, code, { customers: 12 });
    const { nodeId } = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { userId: f.first, treeKey: 'ORG_REPORTING', effectiveTo: null },
    });
    await h.owner.tenant.update({
      where: { id: f.tenantId },
      data: { policyDefaults: { planning: { reapproveOnEdit: false } }, configVersion: { increment: 1 } },
    });
    return { ...f, nodeId };
  };
  type F = Awaited<ReturnType<typeof fixture>>;

  const monthOf = (date: string) => {
    const from = `${date.slice(0, 7)}-01`;
    return {
      from,
      to: shift(new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7), 1)).toISOString().slice(0, 10), -1),
    };
  };
  /** a running monthly plan of the team with `value` visits in the month of `date` */
  const commitment = async (f: F, date: string, value: number) => {
    const { from, to } = monthOf(date);
    const at = { tenantId: f.tenantId, kind: 'MONTH', startDate: day(from) };
    const period =
      (await h.owner.planningPeriod.findFirst({ where: at })) ??
      (await h.owner.planningPeriod.create({ data: { ...at, endDate: day(to) } }));
    const plan = await h.owner.plan.create({
      data: { tenantId: f.tenantId, periodId: period.id, kind: 'MONTH', nodeId: f.nodeId, ...f.planLive },
    });
    await h.owner.planItem.create({
      data: { tenantId: f.tenantId, planId: plan.id, itemType: 'COMMITMENT', metricCode: 'VISIT', value },
    });
  };
  /** a planned visit whose day is not planned yet: no visit record, so it can still be moved or removed */
  const planned = async (f: F, planId: string, owner: string, date: string, k: number) =>
    (
      await h.owner.planItem.create({
        data: {
          tenantId: f.tenantId,
          planId,
          userId: owner,
          date: day(date),
          itemType: 'VISIT',
          state: 'PLANNED',
          customerId: f.customers[k]!,
          createdBy: owner,
        },
      })
    ).id;
  /** the first person's week with one visit per date; `live` = approved */
  const week = async (f: F, mon: string, dates: string[], live: boolean, owner = f.first) => {
    const id = await f.plan(owner, 'WEEK', mon, live ? f.planLive : f.planDraft);
    if (live) await h.owner.plan.update({ where: { id }, data: { submittedAt: new Date(), approvedAt: new Date() } });
    const items: string[] = [];
    for (const [k, d] of dates.entries()) items.push(await planned(f, id, owner, d, k));
    return { id, items };
  };
  const version = async (id: string) => (await h.owner.plan.findUniqueOrThrow({ where: { id } })).version;
  const submit = async (f: F, id: string): Promise<Answer> =>
    f.post(`/plans/${id}/transitions`, { version: await version(id), action: 'submit' });
  const change = async (f: F, id: string, body: object): Promise<Answer> =>
    f.post(`/plans/${id}/change-requests`, { version: await version(id), reason: 'Change', ...body });
  const visit = (f: F, k: number, date: string) => ({ itemType: 'VISIT', customerId: f.customers[k], date });
  const refusal = (r: Answer): unknown[] => [r.status, r.body.error?.code, r.body.error?.details];
  const over = (date: string, parentValue: number, allocated: number): unknown[] => {
    const { from, to } = monthOf(date);
    return [
      409,
      'EXCEEDS_PARENT',
      expect.objectContaining({
        metricCode: 'VISIT',
        parentValue,
        allocated,
        remaining: parentValue - allocated,
        periodStart: from,
        periodEnd: to,
      }),
    ];
  };
  const ok = (r: Answer) => expect(r.status, JSON.stringify(r.body.error)).toBe(200);
  const warned = async (planId: string, action: string) => {
    const row = await h.owner.planVersion.findFirstOrThrow({
      where: { planId, action },
      orderBy: { createdAt: 'desc' },
    });
    const list = (row.snapshot as { warnings?: { code: string; date: string; planned: number; max: number }[] })
      .warnings;
    return (list ?? []).map((w) => [w.code, w.date, w.planned, w.max]);
  };

  it.each([
    ['at a month end', 'MEA', false],
    ['at the turn of the year', 'MEB', true],
  ])(
    'submitting %s: too many visits in the second month are refused, and the answer names it',
    async (_n, code, year) => {
      const f = await fixture(code);
      const { mon, second } = across(f, year);
      await commitment(f, mon, 5);
      await commitment(f, second, 1);
      const w = await week(f, mon, [mon, second, second], false);
      expect(refusal(await submit(f, w.id))).toEqual(over(second, 1, 2));
      // within both: submitted, without a warning
      await h.owner.planItem.update({ where: { id: w.items[2]! }, data: { deletedAt: new Date() } });
      ok(await submit(f, w.id));
      expect(await warned(w.id, 'SUBMIT')).toEqual([]);
    },
  );

  it('submitting: the first month is checked as before, the visits of other weeks count, each in its own month', async () => {
    const f = await fixture('MEC');
    const { mon, second } = across(f);
    await commitment(f, mon, 1);
    await commitment(f, second, 2);
    const first = await week(f, mon, [mon, mon], false);
    expect(refusal(await submit(f, first.id))).toEqual(over(mon, 1, 2));
    await h.owner.planItem.update({ where: { id: first.items[1]! }, data: { deletedAt: new Date() } });
    // a colleague's approved week has one visit in the second month
    await week(f, mon, [second], true, f.taker);
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: f.taker, treeKey: 'ORG_REPORTING' },
      data: { nodeId: f.nodeId },
    });
    const more = (k: number) => planned(f, first.id, f.first, second, k);
    await more(4);
    const itemId = await more(5);
    expect(refusal(await submit(f, first.id))).toEqual(over(second, 2, 3));
    await h.owner.planItem.update({ where: { id: itemId }, data: { deletedAt: new Date() } });
    ok(await submit(f, first.id));
  });

  it('a week without a visit in the second month does not hear about it', async () => {
    const f = await fixture('MED');
    const { mon, second } = across(f);
    await commitment(f, second, 0);
    const w = await week(f, mon, [mon], false);
    ok(await submit(f, w.id));
    expect(await warned(w.id, 'SUBMIT')).toEqual([]);
  });

  it.each([
    ['the second month', 'MEE', 'second'],
    ['the first month', 'MEF', 'mon'],
  ] as const)(
    'a change of an approved week: %s beyond its commitment refuses only what makes it worse',
    async (_n, code, which) => {
      const f = await fixture(code);
      const at = across(f);
      const [date, other] = which === 'mon' ? [at.mon, at.second] : [at.second, at.mon];
      await commitment(f, date, 1);
      await commitment(f, other, 5);
      // approved before the commitment was made: three visits against one
      const w = await week(f, at.mon, [date, date, date, other], true);
      expect(refusal(await change(f, w.id, { add: [visit(f, 6, date)] }))).toEqual(over(date, 1, 4));
      // one removed: better than before, still beyond → applied with a warning
      ok(await change(f, w.id, { remove: [w.items[0]] }));
      expect(await warned(w.id, 'CHANGE_APPLIED')).toEqual([['EXCEEDS_PARENT', monthOf(date).from, 2, 1]]);
      // the other month: not affected
      ok(await change(f, w.id, { add: [visit(f, 7, other)] }));
      // one out, one in: as before
      ok(await change(f, w.id, { remove: [w.items[1]], add: [visit(f, 8, date)] }));
      expect(refusal(await change(f, w.id, { add: [visit(f, 9, date)] }))).toEqual(over(date, 1, 3));
    },
  );

  it('moving a visit from one month into the other in the same week', async () => {
    const f = await fixture('MEG');
    const { mon, second } = across(f);
    await commitment(f, mon, 1);
    await commitment(f, second, 1);
    // two visits in the first month, one in the second
    const w = await week(f, mon, [mon, mon, second], true);
    const move = (id: string, date: string) => ({ update: [{ id, patch: { date } }] });
    // the second month would get a second visit
    expect(refusal(await change(f, w.id, move(w.items[0]!, second)))).toEqual(over(second, 1, 2));
    expect((await h.owner.planItem.findUniqueOrThrow({ where: { id: w.items[0]! } })).date).toEqual(day(mon));
    // with one of its own out of the way the move is fine, and both months keep their commitment
    ok(await change(f, w.id, { remove: [w.items[2]], ...move(w.items[0]!, second) }));
    expect(await warned(w.id, 'CHANGE_APPLIED')).toEqual([]);
    // back again: now the first month has one too many
    expect(refusal(await change(f, w.id, move(w.items[0]!, mon)))).toEqual(over(mon, 1, 2));
  });
});
