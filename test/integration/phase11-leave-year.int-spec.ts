import { randomUUID } from 'node:crypto';
import { RequestContext } from '../../src/common/context/request-context.js';
import { type AuthContext, systemActor } from '../../src/common/decorators/auth-context.js';
import { LeaveBalanceRow, LeavePreview, LeaveRequestRow } from '../../src/contracts/leave.js';
import { LeaveAccrualJob } from '../../src/jobs/field-jobs.js';
import { LeaveAdminService } from '../../src/leave/leave-admin.service.js';
import { LeaveService } from '../../src/leave/leave.service.js';
import { PERM } from '../../src/rbac/permission-keys.js';
import { grantOf } from '../../src/rbac/scope.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/**
 * P11-L1: leave in a leave year that has not begun. On 29 December nobody could ask for 1 January, because the days of
 * the new year are posted in the night the year begins. The clock of these tests stands still at a day of their own.
 */
describeDb('Leave in the next leave year', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let leave: LeaveService;
  let admin: LeaveAdminService;
  let adminId = '';
  let n = 0;

  const at = (iso: string) => vi.setSystemTime(new Date(iso));
  const DECEMBER = '2026-12-29T10:00:00+05:30';
  /** The year has begun, the job runs at 00:30. */
  const MIDNIGHT = '2027-01-01T00:10:00+05:30';
  const auth = (userId: string) => systemActor(A.tenantId, userId);
  /** As the administrator, who sees everybody. */
  const asBoss = <T>(fn: (who: AuthContext) => Promise<T>) =>
    RequestContext.run({ requestId: 'test', scopes: new Map([[PERM.leaveBalanceManage, grantOf('ORG', null)]]) }, () =>
      fn(auth(adminId)),
    );

  /** A new field employee for each test, so that no test sees the leave of another. */
  const person = async () => {
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        name: `Person ${++n}`,
        employeeCode: `LY-${n}`,
        mobile: `98765300${String(n).padStart(2, '0')}`,
        status: 'ACTIVE',
      },
    });
    const { roleId } = await h.owner.userRole.findFirstOrThrow({ where: { userId: A.userId } });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId } });
    return u.id;
  };
  const adjust = (userId: string, typeCode: string, year: number, delta: number) =>
    asBoss((who) => admin.adjust(who, { userId, typeCode, year, delta, reason: 'test' }));
  const input = (typeCode: string, fromDate: string, toDate = fromDate) => ({ typeCode, fromDate, toDate });
  const preview = async (userId: string, typeCode: string, from: string, to?: string) =>
    LeavePreview.strict().parse(await admin.preview(auth(userId), input(typeCode, from, to)));
  const request = (userId: string, typeCode: string, from: string, to?: string) =>
    leave.create(auth(userId), { ...input(typeCode, from, to), reason: 'Family' });
  const row = (userId: string, typeCode: string, year: number) =>
    h.owner.leaveBalance.findFirstOrThrow({ where: { userId, typeCode, year } });
  const runJob = (day: string) => h.app.get(LeaveAccrualJob).runTenant(A.tenantId, { only: ['accrual'], day });
  const refused = async (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: { code: string; details: object }) => ({ code: e.code, details: e.details }),
    );

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'LYA');
    leave = h.app.get(LeaveService);
    admin = h.app.get(LeaveAdminService);
    adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } })).id;
    const casual = await h.owner.masterValue.findFirstOrThrow({ where: { tenantId: A.tenantId, code: 'CASUAL' } });
    await h.owner.masterValue.create({
      data: {
        tenantId: A.tenantId,
        listId: casual.listId,
        code: 'COMP_OFF',
        labels: { en: 'Compensatory off' },
        metadata: { accrualPerMonth: 0, carryForward: false },
      },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  beforeEach(() => at(DECEMBER));
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('29 December: 1 January can be asked for; the answer says that the days are expected, and which', async () => {
    const p = await person();
    expect(await preview(p, 'CASUAL', '2027-01-01')).toMatchObject({
      available: 1,
      afterApproval: 0,
      expected: true,
      parts: [{ year: 2027, requested: 1, posted: 0, accrual: 1, carryForward: 0, available: 1 }],
    });
    const r = await request(p, 'CASUAL', '2027-01-01');
    expect(r.status).toBe('PENDING');
    expect(await row(p, 'CASUAL', 2027)).toMatchObject({ pending: expect.anything() as unknown });
    expect(Number((await row(p, 'CASUAL', 2027)).pending)).toBe(1);
    // the day held for it is not there for a second one
    expect(await refused(request(p, 'CASUAL', '2027-01-04'))).toEqual({
      code: 'INSUFFICIENT_BALANCE',
      details: {
        available: 0,
        requested: 1,
        year: 2027,
        yearStartMonth: 1,
        typeCode: 'CASUAL',
        expected: true,
        parts: [{ year: 2027, requested: 1, posted: -1, accrual: 1, carryForward: 0, available: 0 }],
      },
    });
  });

  it('accrual up to the month of the first day there, carry-forward of what is left after open requests', async () => {
    const p = await person();
    // March: three months
    expect((await preview(p, 'CASUAL', '2027-03-01', '2027-03-03')).parts).toMatchObject([{ accrual: 3 }]);
    expect((await preview(p, 'CASUAL', '2027-01-29', '2027-02-02')).parts).toMatchObject([{ accrual: 1 }]);
    // more months than the year may have days
    expect((await preview(p, 'EARNED', '2027-12-01')).parts).toMatchObject([{ accrual: 15 }]);
    await adjust(p, 'EARNED', 2026, 40);
    expect((await preview(p, 'EARNED', '2027-01-04')).parts).toMatchObject([{ carryForward: 30, accrual: 1.25 }]);
    await adjust(p, 'EARNED', 2026, -28);
    await request(p, 'EARNED', '2026-12-30', '2026-12-31');
    expect((await preview(p, 'EARNED', '2027-01-04')).parts).toMatchObject([{ carryForward: 10, available: 11.25 }]);
    // a type that is not carried: what is left of this year stays there
    await adjust(p, 'CASUAL', 2026, 5);
    expect((await preview(p, 'CASUAL', '2027-01-04')).parts).toMatchObject([{ carryForward: 0, available: 1 }]);
  });

  it('a leave over the end of the year: each year by itself', async () => {
    const p = await person();
    await adjust(p, 'CASUAL', 2026, 2);
    const v = await preview(p, 'CASUAL', '2026-12-30', '2027-01-01');
    expect(v).toMatchObject({ days: 3, available: 3, afterApproval: 0, expected: true });
    expect(v.parts).toEqual([
      { year: 2026, requested: 2, posted: 2, accrual: 0, carryForward: 0, available: 2 },
      { year: 2027, requested: 1, posted: 0, accrual: 1, carryForward: 0, available: 1 },
    ]);
    expect((await request(p, 'CASUAL', '2026-12-30', '2027-01-01')).status).toBe('PENDING');
  });

  it('everything is posted: the years of the request are named all the same, one of them alone is short', async () => {
    const p = await person();
    await adjust(p, 'COMP_OFF', 2026, 7);
    await adjust(p, 'COMP_OFF', 2027, 1);
    const [from, to] = ['2026-12-30', '2027-01-04'];
    const v = await preview(p, 'COMP_OFF', from, to);
    const parts = [
      { year: 2026, requested: 2, posted: 7, accrual: 0, carryForward: 0, available: 7 },
      { year: 2027, requested: 3, posted: 1, accrual: 0, carryForward: 0, available: 1 },
    ];
    // the sum is enough, the second year is not
    expect(v).toMatchObject({ days: 5, available: 8, afterApproval: 3, parts });
    expect(v).not.toHaveProperty('expected');
    const short = {
      available: 1,
      requested: 3,
      year: 2027,
      yearStartMonth: 1,
      typeCode: 'COMP_OFF',
      reason: 'YEAR_NOT_OPENED',
      parts,
    };
    expect(await refused(request(p, 'COMP_OFF', from, to))).toEqual({ code: 'INSUFFICIENT_BALANCE', details: short });

    await adjust(p, 'COMP_OFF', 2027, 2);
    const r = await request(p, 'COMP_OFF', from, to);
    const held = [
      { ...parts[0], posted: 5, available: 5 },
      { ...parts[1], posted: 0, available: 0 },
    ];
    // the figures beside `parts` stay those of the first year
    expect(LeaveRequestRow.parse(r).balance).toEqual({ available: 5, afterApproval: 5, parts: held });
    // several requests in one list: each has its own years
    const one = await request(p, 'COMP_OFF', '2026-12-29');
    const list = await asBoss((who) => admin.list(who, { userId: p, page: 1, pageSize: 20 } as never));
    const balanceOf = (id: string) => list.data.find((x) => x.id === id)!.balance;
    expect(balanceOf(one.id)).toEqual({ available: 4, afterApproval: 4 });
    expect(balanceOf(r.id)).toMatchObject({ available: 4, parts: [{ year: 2026, available: 4 }, { year: 2027 }] });
    const a = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: r.approvalRequestId! } });
    expect((a.recordSnapshot as { data: object }).data).toMatchObject({
      balanceExpected: false,
      balanceParts: [parts[0], { ...parts[1], posted: 3, available: 3 }],
    });
  });

  it('days expected in the second year only: `expected` of a request row stays that of the first year', async () => {
    const p = await person();
    await adjust(p, 'CASUAL', 2026, 2);
    const r = await request(p, 'CASUAL', '2026-12-30', '2027-01-01');
    expect(r.balance).toEqual({
      available: 0,
      afterApproval: 0,
      parts: [
        { year: 2026, requested: 2, posted: 0, accrual: 0, carryForward: 0, available: 0 },
        { year: 2027, requested: 1, posted: -1, accrual: 1, carryForward: 0, available: 0 },
      ],
    });
  });

  it('within the running year everything is posted: no expected days, the answer as before', async () => {
    const p = await person();
    const v = await preview(p, 'CASUAL', '2026-12-30');
    expect(v).toMatchObject({ available: 0, afterApproval: -1 });
    expect(v).not.toHaveProperty('expected');
    expect(v).not.toHaveProperty('parts');
    const no = await refused(request(p, 'CASUAL', '2026-12-30'));
    expect(no?.details).toEqual({ available: 0, requested: 1, year: 2026, yearStartMonth: 1, typeCode: 'CASUAL' });
  });

  it('the approver sees the expected days in the request and in the approval, not a minus', async () => {
    const p = await person();
    const r = await request(p, 'CASUAL', '2027-01-01');
    const parts = [{ year: 2027, requested: 1, posted: -1, accrual: 1, carryForward: 0, available: 0 }];
    expect(LeaveRequestRow.parse(r).balance).toEqual({ available: 0, afterApproval: 0, expected: true, parts });
    const list = await asBoss((who) => admin.list(who, { userId: p, page: 1, pageSize: 20 } as never));
    expect(list.data[0]!.balance).toEqual(r.balance);
    const a = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: r.approvalRequestId! } });
    expect((a.recordSnapshot as { data: object }).data).toMatchObject({
      balanceAvailable: 1,
      balanceAfter: 0,
      balanceExpected: true,
      balanceParts: [{ year: 2027, requested: 1, posted: 0, accrual: 1, carryForward: 0, available: 1 }],
    });
  });

  it('between midnight and the job nothing changes; after the job the same days are posted, none twice', async () => {
    const p = await person();
    await adjust(p, 'EARNED', 2026, 4);
    const ask = () => preview(p, 'EARNED', '2027-01-04');
    const parts = [{ year: 2027, requested: 1, posted: 0, accrual: 1.25, carryForward: 4, available: 5.25 }];
    expect(await ask()).toMatchObject({ available: 5.25, parts });
    at(MIDNIGHT);
    expect(await ask()).toMatchObject({ available: 5.25, expected: true, parts });
    await runJob('2027-01-01');
    const after = await ask();
    expect(after.available).toBe(5.25);
    expect(after).not.toHaveProperty('expected');
    // only the accrual is posted: the year before is still open
    const [year2026, year2027] = [await row(p, 'EARNED', 2026), await row(p, 'EARNED', 2027)];
    await h.owner.leaveBalance.update({ where: { id: year2026.id }, data: { closedAt: null } });
    await h.owner.leaveBalance.update({ where: { id: year2027.id }, data: { opening: 0 } });
    expect(await ask()).toMatchObject({
      available: 5.25,
      parts: [{ year: 2027, requested: 1, posted: 1.25, accrual: 0, carryForward: 4, available: 5.25 }],
    });
    // only the carry-forward is posted
    await h.owner.leaveBalance.update({ where: { id: year2026.id }, data: { closedAt: new Date() } });
    await h.owner.leaveBalance.update({ where: { id: year2027.id }, data: { opening: 4, accrued: 0 } });
    await h.owner.leaveAccrual.deleteMany({ where: { userId: p, kind: 'ACCRUAL', year: 2027 } });
    expect(await ask()).toMatchObject({
      available: 5.25,
      parts: [{ year: 2027, requested: 1, posted: 4, accrual: 1.25, carryForward: 0, available: 5.25 }],
    });
  });

  it('less is carried than expected: the leave stays, and the administrator sees the balance below zero', async () => {
    const p = await person();
    await adjust(p, 'EARNED', 2026, 4);
    const r = await request(p, 'EARNED', '2027-01-04', '2027-01-08');
    await adjust(p, 'EARNED', 2026, -4);
    at(MIDNIGHT);
    await runJob('2027-01-01');
    expect((await h.owner.leaveRequest.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('PENDING');
    const list = await asBoss((who) => admin.balances(who, { userId: p, year: 2027, page: 1, pageSize: 50 }));
    const earned = (list.data as { typeCode: string; available: number }[]).find((b) => b.typeCode === 'EARNED');
    expect(earned?.available).toBe(-3.75);
  });

  it('a type nobody posts days for says so; the administrator can add them before the year begins', async () => {
    const p = await person();
    const details = {
      available: 0,
      requested: 1,
      year: 2027,
      yearStartMonth: 1,
      typeCode: 'COMP_OFF',
      reason: 'YEAR_NOT_OPENED',
    };
    expect(await refused(request(p, 'COMP_OFF', '2027-01-04'))).toEqual({ code: 'INSUFFICIENT_BALANCE', details });
    await adjust(p, 'COMP_OFF', 2027, 1);
    expect((await request(p, 'COMP_OFF', '2027-01-04')).status).toBe('PENDING');
    // two years ahead: only what is posted, also for a type with accrual
    expect((await refused(request(p, 'CASUAL', '2028-01-03')))?.details).toMatchObject({
      available: 0,
      year: 2028,
      reason: 'YEAR_NOT_OPENED',
    });
  });

  it('the month in which the leave year begins comes with the balances, the refusal and the approval', async () => {
    const p = await person();
    const org = { where: { id: A.tenantId } };
    const { policyDefaults } = await h.owner.tenant.findUniqueOrThrow(org);
    const policy = policyDefaults as Record<string, object>;
    const leaveRules = { ...policy.leave, yearStartMonth: 4 };
    await h.owner.tenant.update({ ...org, data: { policyDefaults: { ...policy, leave: leaveRules } } });
    try {
      const of2026 = { year: 2026, yearStartMonth: 4 };
      const own = await admin.mine(auth(p));
      expect(own.balances.length).toBeGreaterThan(1);
      for (const b of own.balances) expect(LeaveBalanceRow.strict().parse(b)).toMatchObject(of2026);
      const list = await asBoss((who) => admin.balances(who, { userId: p, page: 1, pageSize: 50 }));
      for (const b of list.data) expect(b).toMatchObject(of2026);
      expect(await adjust(p, 'COMP_OFF', 2026, 1)).toMatchObject(of2026);
      expect((await refused(adjust(p, 'COMP_OFF', 2026, -2)))?.details).toMatchObject(of2026);
      // February belongs to the year that began in April
      expect((await refused(request(p, 'COMP_OFF', '2027-02-01', '2027-02-02')))?.details).toMatchObject(of2026);
      const r = await request(p, 'COMP_OFF', '2027-02-01');
      const a = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: r.approvalRequestId! } });
      expect((a.recordSnapshot as { data: object }).data).toMatchObject({ yearStartMonth: 4 });
    } finally {
      await h.owner.tenant.update({ ...org, data: { policyDefaults: policyDefaults as object } });
    }
  });

  it('a person the job posts nothing for has nothing to expect', async () => {
    const role = await h.owner.role.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        key: 'LY_OFFICE',
        name: 'Office',
        status: 'ACTIVE',
        dataScope: 'OWN',
        permissionKeys: ['leave.request.create'],
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    const p = await person();
    await h.owner.userRole.updateMany({ where: { userId: p }, data: { roleId: role.id } });
    expect(await preview(p, 'CASUAL', '2027-01-04')).toMatchObject({ available: 0, afterApproval: -1 });
  });
});
