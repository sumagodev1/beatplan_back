import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import pg from 'pg';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { TrackingAdminService } from '../../src/tracking/tracking-admin.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

/** B3c test list of the comparison (coordinator 2026-12-29; PHASE11_CONTRACT §2.4, §11.2 row B3c). */
describeDb('Phase 11 B3c — the cases of §2.4', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let T: string;
  let job: InsightsFactsJob;
  let role: string;
  let c: pg.Client;
  let tz = 'Asia/Kolkata';

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'B3X');
    T = A.tenantId;
    job = h.app.get(InsightsFactsJob);
    c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    await h.owner.user.update({ where: { id: A.userId }, data: { createdAt: new Date('2020-01-01T00:00:00Z') } });
    role = (
      await h.owner.role.findFirstOrThrow({
        where: { tenantId: T, deletedAt: null, permissionKeys: { has: 'att.record.mark' } },
        orderBy: { createdAt: 'asc' },
      })
    ).id;
    await job.runTenant(T, { day: A.today, hhmm: '00:10', only: ['partitions', 'rollover', 'marks'] });
  }, 120_000);
  afterAll(async () => {
    await c?.end();
    await h?.close();
  });

  const at = (day: IsoDay, hhmm: string) => {
    const off = new Date(`${day}T12:00:00Z`).toLocaleString('en-US', { timeZone: tz, timeZoneName: 'longOffset' });
    const m = /GMT([+-]\d{2}:\d{2})?/.exec(off);
    return new Date(`${day}T${hhmm}:00${m?.[1] ?? 'Z'}`);
  };
  let pn = 0;
  const person = async (mark = true) => {
    const u = await h.owner.user.create({
      data: {
        tenantId: T,
        name: `Case ${++pn}`,
        mobile: `98${String(Date.now()).slice(-6)}${String(pn).padStart(2, '0')}`,
        employeeCode: `B3X-${pn}-${randomUUID().slice(0, 4)}`,
        createdAt: new Date('2020-01-01T00:00:00Z'),
      },
    });
    if (mark) await h.owner.userRole.create({ data: { tenantId: T, userId: u.id, roleId: role } });
    return u.id;
  };
  const run = async (days: [string, IsoDay][], now?: { day: IsoDay; hhmm: string }) => {
    await h.owner.kpiDirtyMark.createMany({
      data: days.map(([userId, d]) => ({ tenantId: T, userId, date: D(d), reason: 'test' })),
    });
    for (let i = 0; i < 2; i++)
      await job.runTenant(T, {
        day: now?.day ?? A.today,
        hhmm: now?.hhmm ?? '10:00',
        ...(now ? { now: at(now.day, now.hhmm) } : {}),
        only: ['marks'],
      });
  };
  const fact = (userId: string, d: IsoDay) =>
    h.owner.kpiDailyFact.findFirstOrThrow({ where: { tenantId: T, userId, date: D(d), edition: 'LIVE' } });
  const num = (v: unknown) => (v === null ? null : Number(v));
  const att = (
    userId: string,
    d: IsoDay,
    from: string | null,
    to: string | null,
    x: { toDay?: IsoDay; fw?: string } = {},
  ) =>
    h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId,
        date: D(d),
        checkInAt: from ? at(d, from) : null,
        checkOutAt: to ? at(x.toDay ?? d, to) : null,
        fieldWorkStartedAt: x.fw ? at(d, x.fw) : null,
        source: 'SYNC',
      },
    });
  const samples = async (userId: string, d: IsoDay, times: string[]) => {
    for (const t of times) {
      const ts = at(d, t);
      await c.query(
        `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
         VALUES (gen_random_uuid(), $1, $2, $3, ($3::timestamptz AT TIME ZONE $4)::date, 18.52, 73.85, 10)`,
        [T, userId, ts, tz],
      );
    }
  };
  const policy = async (patch: { gps?: Record<string, unknown>; attendance?: Record<string, unknown> }) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: T } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Prisma.InputJsonObject>;
    await h.owner.tenant.update({
      where: { id: T },
      data: {
        policyDefaults: {
          ...pd,
          gps: { ...(pd.gps ?? {}), ...(patch.gps ?? {}) } as Prisma.InputJsonObject,
          attendance: { ...(pd.attendance ?? {}), ...(patch.attendance ?? {}) } as Prisma.InputJsonObject,
        },
        configVersion: { increment: 1 },
      },
    });
  };
  /** a past day that is a working day of the default calendar (no weekly off, no holiday) */
  const workday = async (back: number) => {
    const u = await person();
    for (let b = back; b < back + 7; b++) {
      const d = addDays(A.today, -b);
      await run([[u, d]]);
      if (Number((await fact(u, d)).workingDay) === 1) return d;
    }
    throw new Error('no working day');
  };

  // ── tracking (§2.4 expected / tracked minutes) ──
  it('window 09:00 to 13:00, interval 15, positions 09:00, 09:20, 11:20: expected 240, tracked 80', async () => {
    await policy({ gps: { mode: 'PERIODIC', periodicMinutes: 15 } });
    const u = await person();
    const d = addDays(A.today, -10);
    await att(u, d, '09:00', '13:00');
    await samples(u, d, ['09:00', '09:20', '11:20']);
    await run([[u, d]]);
    const f = await fact(u, d);
    expect([f.expectedMinutes, f.trackedMinutes]).toEqual([240, 80]);
  });

  it('check-in without positions: expected = the window, tracked 0; tracking disabled: 0 and 0', async () => {
    const u = await person();
    const d = addDays(A.today, -11);
    await att(u, d, '09:00', '13:00');
    await run([[u, d]]);
    expect([(await fact(u, d)).expectedMinutes, (await fact(u, d)).trackedMinutes]).toEqual([240, 0]);
    const v = await person();
    await att(v, d, '09:00', '13:00');
    await samples(v, d, ['09:00', '10:00']);
    await policy({ gps: { mode: 'DISABLED' } });
    try {
      await run([[v, d]]);
      expect([(await fact(v, d)).expectedMinutes, (await fact(v, d)).trackedMinutes]).toEqual([0, 0]);
    } finally {
      await policy({ gps: { mode: 'PERIODIC' } });
    }
  });

  it('check-in 20:00, check-out 02:00 the next day: expected 240 (the window ends at midnight)', async () => {
    const u = await person();
    const d = addDays(A.today, -12);
    await att(u, d, '20:00', '02:00', { toDay: addDays(d, 1) });
    await run([[u, d]]);
    expect((await fact(u, d)).expectedMinutes).toBe(240);
  });

  it('start-field-work step an hour after check-in: the window opens at the step', async () => {
    await policy({ attendance: { startFieldWorkStep: true } });
    try {
      const u = await person();
      const d = addDays(A.today, -13);
      await att(u, d, '09:00', '13:00', { fw: '10:00' });
      await run([[u, d]]);
      expect((await fact(u, d)).expectedMinutes).toBe(180);
    } finally {
      await policy({ attendance: { startFieldWorkStep: false } });
    }
  });

  it('policy changed later and the day calculated again: the stored rule is used', async () => {
    const u = await person();
    const d = addDays(A.today, -14);
    await att(u, d, '09:00', '13:00');
    await samples(u, d, ['09:00', '10:00']);
    await run([[u, d]]);
    // interval 15: gap 60 → capped 30, tail 180 → capped 30
    expect((await fact(u, d)).trackedMinutes).toBe(60);
    await policy({ gps: { periodicMinutes: 60 } });
    try {
      await run([[u, d]]);
      const f = await fact(u, d);
      expect(f.trackedMinutes).toBe(60);
      expect((f.trackingRule as { intervalSec: number }).intervalSec).toBe(900);
    } finally {
      await policy({ gps: { periodicMinutes: 15 } });
    }
  });

  it('positions deleted (older than the raw cut), then the attendance corrected: the stored values stay', async () => {
    const u = await person();
    const d = addDays(A.today, -95);
    const day = await att(u, d, '09:00', '17:00');
    await run([[u, d]]);
    await h.owner.kpiDailyFact.updateMany({
      where: { tenantId: T, userId: u, date: D(d), edition: 'LIVE' },
      data: { expectedMinutes: 300, trackedMinutes: 200, distanceKm: 7.5 },
    });
    await h.owner.attendanceDay.update({
      where: { id: day.id },
      data: { checkOutAt: at(d, '18:00'), source: 'CORRECTION' },
    });
    await run([[u, d]]);
    const f = await fact(u, d);
    expect([f.expectedMinutes, f.trackedMinutes, num(f.distanceKm)]).toEqual([300, 200, 7.5]);
  });

  // ── approvals, claims, tasks ──
  it('three approvals of 1 min 30 s each: 3 decided, 4.5 minutes', async () => {
    const u = await person();
    const d = addDays(A.today, -20);
    for (let i = 0; i < 3; i++) {
      const created = at(d, `1${i}:00`);
      await h.owner.approvalRequest.create({
        data: {
          tenantId: T,
          ruleKey: 'b3x',
          ruleVersion: 1,
          entityKey: 'leave_request',
          recordId: randomUUID(),
          recordVersion: 1,
          action: 'submit',
          requesterUserId: u,
          status: 'APPROVED',
          stepCount: 1,
          createdAt: created,
          decidedAt: new Date(created.getTime() + 90_000),
        },
      });
    }
    await run([[u, d]]);
    const f = await fact(u, d);
    expect([num(f.approvalsDecided), num(f.approvalMinutes)]).toEqual([3, 4.5]);
  });

  it('claims rejected, not decided, cancelled: 0; paid: counts (by the item day)', async () => {
    const u = await person();
    const d = addDays(A.today, -21);
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'expense_claim', isPublished: true },
    });
    const st = (cat: string, not?: string) =>
      (w.definition as { states: { code: string; category: string }[] }).states.find(
        (s) => s.category === cat && s.code !== not,
      )!.code;
    let n = 0;
    const claim = async (status: string, approved: number | null, decided: boolean, amount: number) => {
      const id = randomUUID();
      await h.owner.expenseClaim.create({
        data: {
          id,
          tenantId: T,
          number: `B3X-${randomUUID().slice(0, 6)}-${++n}`,
          userId: u,
          periodFrom: D(d),
          periodTo: D(d),
          status,
          workflowVersion: w.version,
          currency: 'INR',
          totalAmount: amount,
          approvedAmount: approved,
          submittedAt: at(d, '18:00'),
          decidedAt: decided ? at(d, '19:00') : null,
        },
      });
      await h.owner.expenseItem.create({
        data: {
          tenantId: T,
          claimId: id,
          typeCode: 'TRAVEL',
          date: D(d),
          amount,
          approvedAmount: approved,
          sortOrder: 0,
        },
      });
    };
    const rejected = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (s) => s.category === 'CANCELLED' && /REJECT/.test(s.code),
    )!.code;
    const cancelled = st('CANCELLED', rejected);
    await claim(rejected, 100, true, 100);
    await claim(st('IN_PROGRESS'), null, false, 200);
    await claim(cancelled, 300, true, 300);
    await claim(st('DONE'), 40.25, true, 50);
    await run([[u, d]]);
    expect(num((await fact(u, d)).expenseApproved)).toBe(40.25);
  });

  it('task due tomorrow, closed today: 0 today', async () => {
    const u = await person();
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'task', isPublished: true },
    });
    const done = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (s) => s.category === 'DONE',
    )!.code;
    await h.owner.task.create({
      data: {
        id: randomUUID(),
        batchId: randomUUID(),
        tenantId: T,
        title: 'early',
        categoryCode: 'GENERAL',
        dueAt: at(addDays(A.today, 1), '17:00'),
        assigneeUserId: u,
        status: done,
        workflowVersion: w.version,
        closedAt: at(A.today, '09:30'),
      },
    });
    await run([[u, A.today]], { day: A.today, hhmm: '10:00' });
    const f = await fact(u, A.today);
    expect([f.tasksDue, f.tasksClosed]).toEqual([0, 0]);
  });

  // ── who is expected (§2.4 working_day) ──
  it('no att.record.mark: working 0, tasks and distance still count', async () => {
    const u = await person(false);
    const d = addDays(A.today, -22);
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: T, key: 'task', isPublished: true },
    });
    const open = (w.definition as { states: { code: string; category: string }[] }).states.find(
      (s) => s.category === 'OPEN',
    )!.code;
    await h.owner.task.create({
      data: {
        id: randomUUID(),
        batchId: randomUUID(),
        tenantId: T,
        title: 'manager task',
        categoryCode: 'GENERAL',
        dueAt: at(d, '17:00'),
        assigneeUserId: u,
        status: open,
        workflowVersion: w.version,
      },
    });
    await h.owner.locationDailySummary.create({
      data: { tenantId: T, userId: u, date: D(d), distanceKm: 3.25, samples: 2, computedAt: new Date() },
    });
    await run([[u, d]]);
    const f = await fact(u, d);
    expect([num(f.workingDay), f.tasksDue, num(f.distanceKm)]).toEqual([0, 1, 3.25]);
  });

  it('inactive for two days: 0 on these days; last working day and joining day with the day after and before', async () => {
    const d = await workday(30);
    const days = [-1, 0, 1, 2, 3].map((k) => addDays(d, k));
    const status = (u: string, from: string | null, to: string, on: IsoDay) =>
      h.owner.employeeStatusHistory.create({
        data: { tenantId: T, userId: u, fromStatus: from, toStatus: to, effectiveOn: D(on) },
      });
    const wds = async (u: string) => {
      await run(days.map((x) => [u, x] as [string, IsoDay]));
      const out: number[] = [];
      for (const x of days) out.push(Number((await fact(u, x)).workingDay));
      return out;
    };
    const ref = await wds(await person());
    // inactive from d to d + 1, active again on d + 2
    const i = await person();
    await status(i, 'ACTIVE', 'INACTIVE', d);
    await status(i, 'INACTIVE', 'ACTIVE', addDays(d, 2));
    expect(await wds(i)).toEqual(ref.map((x, k) => (k === 1 || k === 2 ? 0 : x)));
    // leaver: the exit is dated on the last working day d (counts), nothing after
    const l = await person();
    await status(l, 'ACTIVE', 'EXITED', d);
    await h.owner.user.update({ where: { id: l }, data: { status: 'EXITED' as never } });
    expect(await wds(l)).toEqual(ref.map((x, k) => (k <= 1 ? x : 0)));
    // joiner: joining date d (counts), nothing before
    const j = await person();
    await h.owner.employeeProfile.upsert({
      where: { tenantId_userId: { tenantId: T, userId: j } },
      create: { tenantId: T, userId: j, joiningDate: D(d) },
      update: { joiningDate: D(d) },
    });
    expect(await wds(j)).toEqual(ref.map((x, k) => (k >= 1 ? x : 0)));
  });

  it('approved leave tomorrow: every attendance figure of tomorrow is 0', async () => {
    const u = await person();
    const t = addDays(A.today, 1);
    await h.owner.leaveRequest.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        userId: u,
        typeCode: 'CL',
        fromDate: D(t),
        toDate: D(t),
        days: 1,
        dayList: [],
        status: 'APPROVED',
        reason: 'b3x',
        decidedAt: new Date(),
      },
    });
    await att(u, t, null, null);
    await run([[u, t]]);
    const f = await fact(u, t);
    expect([f.workingDay, f.leaveDays, f.absentDays, f.attendedDays].map(num)).toEqual([0, 0, 0, 0]);
  });

  // ── an organization in America/New_York over the end of summer time (25 hours on 1 November 2026) ──
  // the change of the time zone marks every stored day of the organization again (a range over years here): that work
  // is not what this case checks and took the run past 30 s under load, so its range marks are removed
  const zone = async (z: string) => {
    await h.owner.tenant.update({ where: { id: T }, data: { timezone: z } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: T, reason: 'timezone' } });
    tz = z;
  };

  it('America/New_York over a clock change: the day has 25 hours of window and positions', async () => {
    await zone('America/New_York');
    try {
      const u = await person();
      const d = '2026-11-01' as IsoDay;
      // 00:30 EDT (UTC-4) to 23:30 EST (UTC-5): 24 hours
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: T,
          userId: u,
          date: D(d),
          checkInAt: new Date('2026-11-01T04:30:00Z'),
          checkOutAt: new Date('2026-11-02T04:30:00Z'),
          source: 'SYNC',
        },
      });
      const t0 = new Date('2026-11-01T04:30:00Z').getTime();
      for (let k = 0; k <= 96; k++) {
        const ts = new Date(t0 + k * 15 * 60_000);
        await c.query(
          `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
           VALUES (gen_random_uuid(), $1, $2, $3, ($3::timestamptz AT TIME ZONE 'America/New_York')::date, 18.52, 73.85, 10)`,
          [T, u, ts],
        );
      }
      await run([[u, d]]);
      const f = await fact(u, d);
      expect([f.expectedMinutes, f.trackedMinutes]).toEqual([1440, 1440]);
    } finally {
      await zone('Asia/Kolkata');
    }
  });

  it('security check L1: after a change of the time zone a day that still has all its positions gets its minutes (the positions of its window are counted, not its old recorded_on)', async () => {
    const u = await person();
    const d = addDays(A.today, -3);
    // a whole day of Singapore, recorded while the organization was in Kolkata: the first 2½ hours have the day before
    // as recorded_on
    const t0 = new Date(`${d}T00:00:00+08:00`).getTime();
    for (let k = 0; k < 96; k++)
      await c.query(
        `INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
         VALUES (gen_random_uuid(), $1, $2, $3, ($3::timestamptz AT TIME ZONE 'Asia/Kolkata')::date, 18.52 + $4 * 0.0001, 73.85, 10)`,
        [T, u, new Date(t0 + k * 15 * 60_000), k],
      );
    await zone('Asia/Singapore');
    try {
      await h.owner.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: T,
          userId: u,
          date: D(d),
          checkInAt: new Date(`${d}T00:05:00+08:00`),
          checkOutAt: new Date(`${d}T23:50:00+08:00`),
          source: 'SYNC',
        },
      });
      // the summary of the day in the new zone counts all 96
      await h.app.get(PrismaService).withTenant(T, async (tx) => {
        await tx.$executeRaw`INSERT INTO location_summary_dirty (tenant_id, user_id, date) VALUES (${T}::uuid, ${u}::uuid, ${d}::date)`;
        await h.app.get(TrackingAdminService).summarize(tx, T, addDays(d, 1));
      });
      expect(
        (await h.owner.locationDailySummary.findFirstOrThrow({ where: { tenantId: T, userId: u, date: D(d) } }))
          .samples,
      ).toBe(96);
      await run([[u, d]]);
      const f = await fact(u, d);
      expect(f.trackedMinutes).toBeGreaterThan(1300);
    } finally {
      await zone('Asia/Kolkata');
    }
  });
});
