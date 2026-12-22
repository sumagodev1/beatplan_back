/* eslint-disable @typescript-eslint/require-await -- async test doubles mirror the Prisma API */
/**
 * Phase 3 test-engineer: renewal / expiry decisions and the renewal-reminder job with mocked persistence and a fake
 * clock (Asia/Kolkata). Covers: month-end anchor of consecutive renewals, grace days, trial expiry → status, trial
 * conversion, scheduled (next-cycle) plan change applied at renewal, PENDING → OVERDUE, per-organization failure
 * isolation and reminder subjects.
 */
import { Prisma } from '../generated/prisma/client.js';
import type { Tenant, TenantSubscription } from '../generated/prisma/client.js';
import type { JobContext } from '../jobs/scheduled-job.js';
import { RenewalReminderJob, SubscriptionExpiryJob } from './billing-jobs.js';
import { SubscriptionsService } from './subscriptions.service.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const d = (day: string) => new Date(`${day}T00:00:00.000Z`);

function tenant(over: Partial<Tenant> = {}): Tenant {
  return {
    id: TENANT_ID,
    code: 'ACME',
    name: 'Acme',
    timezone: 'Asia/Kolkata',
    status: 'ACTIVE',
    maxHierarchyLevels: 5,
    entitlementVersion: 1,
    contactEmail: 'billing@acme.test',
    ...over,
  } as Tenant;
}

function sub(over: Partial<TenantSubscription> = {}): TenantSubscription {
  return {
    id: 'sub-1',
    tenantId: TENANT_ID,
    planId: 'plan-growth',
    billingCycle: 'MONTHLY',
    status: 'ACTIVE',
    startDate: d('2027-01-01'),
    endDate: d('2027-01-31'),
    trialEndsOn: null,
    priceAmount: new Prisma.Decimal('4999'),
    currency: 'INR',
    levelsBand: 5,
    paymentStatus: 'PAID',
    autoRenew: true,
    scheduledPlanId: null,
    scheduledBillingCycle: null,
    version: 1,
    ...over,
  } as TenantSubscription;
}

/** A tx whose tenantSubscription.update returns the merged row; prices per (plan, cycle). */
function fakeTx(prices: Record<string, string> = {}) {
  const updates: Record<string, unknown>[] = [];
  const history: Record<string, unknown>[] = [];
  const tx = {
    planPrice: {
      findMany: vi.fn(async ({ where }: { where: { planId: string; billingCycle: string } }) => {
        const amount = prices[`${where.planId}:${where.billingCycle}`];
        return amount
          ? [{ id: 'p', minLevels: 1, maxLevels: null, amount: new Prisma.Decimal(amount), currency: 'INR' }]
          : [];
      }),
    },
    tenantSubscription: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        updates.push(data);
        return { ...sub(), ...data, version: 2 };
      }),
    },
    subscriptionHistory: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => history.push(data)) },
  };
  return { tx, updates, history };
}

function service() {
  const sync = { before: vi.fn(async () => ({ modules: {}, features: {}, limits: {} })), after: vi.fn(async () => []) };
  const svc = new SubscriptionsService(
    {} as never,
    sync as never,
    { record: vi.fn() },
    { record: vi.fn(), recordMany: vi.fn() },
    { enqueue: vi.fn(), enqueueMany: vi.fn() },
    {} as never,
    {} as never, // TenantLifecycleService (review C-M3: renew / assign move the organization status; unused here)
  );
  return { svc, sync };
}

const SYSTEM = { type: 'SYSTEM' } as const;
const iso = (v: unknown) => (v as Date).toISOString().slice(0, 10);

describe('SubscriptionsService.rolloverInTx — next period dates', () => {
  afterEach(() => vi.useRealTimers());
  const PRICES = { 'plan-growth:MONTHLY': '4999', 'plan-growth:ANNUAL': '49990', 'plan-pro:MONTHLY': '9999' };

  it('renews on the day after the end: next period starts end + 1 with the catalogue price, payment PENDING', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-31T19:00:00.000Z')); // 1 Feb 00:30 IST
    const { svc, sync } = service();
    const { tx, updates, history } = fakeTx(PRICES);
    await svc.rolloverInTx(tx as never, tenant(), sub(), SYSTEM, 'auto');
    expect(iso(updates[0]!.startDate)).toBe('2027-02-01');
    expect(iso(updates[0]!.endDate)).toBe('2027-02-28');
    expect(updates[0]).toMatchObject({ status: 'ACTIVE', paymentStatus: 'PENDING', scheduledPlanId: null });
    expect(String(updates[0]!.priceAmount)).toBe('4999');
    expect(history[0]).toMatchObject({ action: 'RENEWED', actorType: 'SYSTEM' });
    expect(sync.after).toHaveBeenCalledWith(
      tx,
      TENANT_ID,
      expect.anything(),
      expect.objectContaining({ source: 'RENEWAL' }),
    );
  });

  it('a scheduled (next-cycle) plan + cycle change applies at renewal and is cleared', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-31T19:00:00.000Z'));
    const { svc } = service();
    const { tx, updates } = fakeTx({ ...PRICES, 'plan-pro:ANNUAL': '99990' });
    await svc.rolloverInTx(
      tx as never,
      tenant(),
      sub({ scheduledPlanId: 'plan-pro', scheduledBillingCycle: 'ANNUAL' }),
      SYSTEM,
      'auto',
    );
    expect(updates[0]).toMatchObject({ planId: 'plan-pro', billingCycle: 'ANNUAL', scheduledPlanId: null });
    expect(iso(updates[0]!.startDate)).toBe('2027-02-01');
    expect(iso(updates[0]!.endDate)).toBe('2028-01-31');
    expect(String(updates[0]!.priceAmount)).toBe('99990');
  });

  it('a TRIAL converts: CONVERTED history, period starts the day after the trial, trialEndsOn kept', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-14T19:00:00.000Z')); // 15 Jan IST
    const { svc } = service();
    const { tx, updates, history } = fakeTx(PRICES);
    await svc.rolloverInTx(
      tx as never,
      tenant({ status: 'TRIAL' }),
      sub({ status: 'TRIAL', endDate: d('2027-01-14'), trialEndsOn: d('2027-01-14'), paymentStatus: 'NOT_REQUIRED' }),
      SYSTEM,
      'convert',
    );
    expect(iso(updates[0]!.startDate)).toBe('2027-01-15');
    expect(iso(updates[0]!.trialEndsOn)).toBe('2027-01-14');
    expect(history[0]).toMatchObject({ action: 'CONVERTED' });
  });

  it('an EXPIRED subscription restarts today (organization calendar day, Asia/Kolkata)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-03-09T20:00:00.000Z')); // 10 Mar 01:30 IST
    const { svc } = service();
    const { tx, updates } = fakeTx(PRICES);
    await svc.rolloverInTx(tx as never, tenant({ status: 'EXPIRED' }), sub({ status: 'EXPIRED' }), SYSTEM, 'restart');
    expect(iso(updates[0]!.startDate)).toBe('2027-03-10');
    expect(iso(updates[0]!.endDate)).toBe('2027-04-09');
  });

  it('no price for the (scheduled) plan / cycle / depth band → VALIDATION_FAILED, nothing written', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-31T19:00:00.000Z'));
    const { svc } = service();
    const { tx, updates } = fakeTx(PRICES);
    await expect(
      svc.rolloverInTx(
        tx as never,
        tenant(),
        sub({ scheduledPlanId: 'plan-pro', scheduledBillingCycle: 'QUARTERLY' }),
        SYSTEM,
        'x',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(updates).toHaveLength(0);
  });

  /**
   * BUG (month-end anchor): a monthly subscription that started on the 31st must keep its anniversary — 31 Jan →
   * 28 Feb (clamped) → 31 Mar → 30 Apr … Renewals start from "previous end + 1" (28 Feb), so every later period
   * starts on the 28th forever (Mar 28, Apr 28 …).
   */
  it('consecutive monthly renewals of a 31st-of-month subscription keep the 31st anniversary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { svc } = service();
    let current = sub({ startDate: d('2027-01-31'), endDate: d('2027-02-27') });
    const starts: string[] = [];
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(new Date(`${iso(new Date(current.endDate.getTime() + 86_400_000))}T00:00:00.000Z`));
      const { tx, updates } = fakeTx(PRICES);
      await svc.rolloverInTx(tx as never, tenant(), current, SYSTEM, 'auto');
      current = sub({ startDate: updates[0]!.startDate as Date, endDate: updates[0]!.endDate as Date });
      starts.push(iso(current.startDate));
    }
    expect(starts).toEqual(['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']);
  });

  /**
   * BUG (grace days): with billing.policy.graceDays = 3 the expiry job only acts on end + 4. rolloverInTx then sees
   * "more than one day late" and starts the new period TODAY, so the grace days are free and the anniversary moves
   * by graceDays + 1 every cycle. An auto-renewal of an ACTIVE, paid subscription must continue at end + 1.
   */
  it('auto-renewal run after the grace days still starts the next period at end + 1 (continuous service)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-02-03T19:00:00.000Z')); // 4 Feb IST = end (31 Jan) + 3 grace + 1
    const { svc } = service();
    const { tx, updates } = fakeTx(PRICES);
    await svc.rolloverInTx(tx as never, tenant(), sub(), SYSTEM, 'auto');
    expect(iso(updates[0]!.startDate)).toBe('2027-02-01');
    expect(iso(updates[0]!.endDate)).toBe('2027-02-28');
  });
});

describe('SubscriptionsService.expireInTx', () => {
  it.each([
    ['PENDING', 'OVERDUE'],
    ['PAID', 'PAID'],
    ['NOT_REQUIRED', 'NOT_REQUIRED'],
    ['WAIVED', 'WAIVED'],
  ] as const)('payment %s → %s; status EXPIRED effective the day after the end', async (from, to) => {
    const { svc, sync } = service();
    const { tx, updates, history } = fakeTx();
    await svc.expireInTx(tx as never, tenant(), sub({ paymentStatus: from }), SYSTEM, 'ended');
    expect(updates[0]).toMatchObject({ status: 'EXPIRED', paymentStatus: to });
    expect(iso(history[0]!.effectiveDate)).toBe('2027-02-01');
    expect(sync.after).toHaveBeenCalledWith(
      tx,
      TENANT_ID,
      expect.anything(),
      expect.objectContaining({ source: 'EXPIRY' }),
    );
  });
});

// ── Subscription expiry job ──
function expiryJob(
  subs: TenantSubscription[],
  tenants: Tenant[],
  policy = { renewalReminderDays: [30, 15, 7, 1], graceDays: 0 },
) {
  const prisma = {
    withPlatform: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ tenantSubscription: { findMany: async () => subs } }),
    ),
    // Review S-M1: the job re-reads the subscription FOR UPDATE inside the organization's transaction.
    withTenant: vi.fn(async (_id: string, fn: (tx: unknown) => unknown) =>
      fn({
        $queryRaw: async () => [],
        tenantSubscription: {
          findUnique: async ({ where }: { where: { id: string } }) => subs.find((s) => s.id === where.id) ?? null,
        },
      }),
    ),
    client: { tenant: { findMany: async () => tenants } },
  };
  const subscriptions = {
    billingPolicy: vi.fn(async () => policy),
    rolloverInTx: vi.fn(async () => undefined),
    expireInTx: vi.fn(async () => undefined),
  };
  const lifecycle = { changeStatusInTx: vi.fn(async () => ({ action: 'x', revoked: 0 })) };
  const job = new SubscriptionExpiryJob(prisma as never, subscriptions as never, lifecycle as never);
  return { job, subscriptions, lifecycle };
}
const at = (asOf: string): JobContext => ({ asOf, asOfFixed: true, trigger: 'MANUAL' });

describe('billing.subscription-expiry decisions', () => {
  it('does nothing on the last day or inside the grace days; acts on end + grace + 1', async () => {
    const s = sub({ paymentStatus: 'PENDING' });
    const a = expiryJob([s], [tenant()], { renewalReminderDays: [30], graceDays: 2 });
    await a.job.run(at('2027-01-31'));
    await a.job.run(at('2027-02-02'));
    expect(a.subscriptions.expireInTx).not.toHaveBeenCalled();
    const r = await a.job.run(at('2027-02-03'));
    expect(r).toMatchObject({ expired: 1, tenantsExpired: 1 });
  });

  it.each([
    ['ACTIVE + autoRenew + PAID', { status: 'ACTIVE', paymentStatus: 'PAID' }, 'renew'],
    ['ACTIVE + autoRenew + WAIVED', { status: 'ACTIVE', paymentStatus: 'WAIVED' }, 'renew'],
    ['ACTIVE + autoRenew + PENDING', { status: 'ACTIVE', paymentStatus: 'PENDING' }, 'expire'],
    ['ACTIVE + PAID but autoRenew off', { status: 'ACTIVE', paymentStatus: 'PAID', autoRenew: false }, 'expire'],
    ['TRIAL (payment not required)', { status: 'TRIAL', paymentStatus: 'NOT_REQUIRED' }, 'expire'],
    ['TRIAL + PAID + scheduled plan', { status: 'TRIAL', paymentStatus: 'PAID', scheduledPlanId: 'plan-pro' }, 'renew'],
  ] as const)('%s → %s', async (_name, over, outcome) => {
    const { job, subscriptions, lifecycle } = expiryJob([sub(over)], [tenant()]);
    await job.run(at('2027-02-01'));
    if (outcome === 'renew') {
      expect(subscriptions.rolloverInTx).toHaveBeenCalledTimes(1);
      expect(subscriptions.expireInTx).not.toHaveBeenCalled();
      expect(lifecycle.changeStatusInTx).not.toHaveBeenCalled();
    } else {
      expect(subscriptions.expireInTx).toHaveBeenCalledTimes(1);
      expect(lifecycle.changeStatusInTx).toHaveBeenCalledWith(
        expect.anything(),
        TENANT_ID,
        'ACTIVE',
        'EXPIRED',
        expect.any(String),
        expect.objectContaining({ type: 'SYSTEM' }),
      );
    }
  });

  it('trial expiry moves a TRIAL organization to EXPIRED; a SUSPENDED organization keeps its status', async () => {
    const trial = expiryJob([sub({ status: 'TRIAL', paymentStatus: 'NOT_REQUIRED' })], [tenant({ status: 'TRIAL' })]);
    await trial.job.run(at('2027-02-01'));
    expect(trial.lifecycle.changeStatusInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      'TRIAL',
      'EXPIRED',
      expect.any(String),
      expect.anything(),
    );
    const suspended = expiryJob([sub({ paymentStatus: 'PENDING' })], [tenant({ status: 'SUSPENDED' })]);
    const r = await suspended.job.run(at('2027-02-01'));
    expect(r).toMatchObject({ expired: 1, tenantsExpired: 0 });
    expect(suspended.lifecycle.changeStatusInTx).not.toHaveBeenCalled();
  });

  it('a failing organization never stops the others (counted as failed)', async () => {
    const other = '22222222-2222-4222-8222-222222222222';
    const { job, subscriptions } = expiryJob(
      [sub({ paymentStatus: 'PENDING' }), sub({ id: 'sub-2', tenantId: other, paymentStatus: 'PENDING' })],
      [tenant(), tenant({ id: other, code: 'OTHER' })],
    );
    subscriptions.expireInTx.mockRejectedValueOnce(new Error('boom'));
    const r = await job.run(at('2027-02-01'));
    expect(r).toMatchObject({ checked: 2, failed: 1, expired: 1 });
  });

  it("scheduled runs use each organization's own calendar day (Asia/Kolkata vs UTC at 20:00 UTC)", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2027-01-31T20:00:00.000Z')); // 1 Feb 01:30 IST, still 31 Jan in UTC
      const utcId = '33333333-3333-4333-8333-333333333333';
      const { job, subscriptions } = expiryJob(
        [sub({ paymentStatus: 'PENDING' }), sub({ id: 'sub-u', tenantId: utcId, paymentStatus: 'PENDING' })],
        [tenant(), tenant({ id: utcId, code: 'UTC', timezone: 'UTC' })],
      );
      await job.run({ asOf: '2027-01-31', asOfFixed: false, trigger: 'SCHEDULE' });
      expect(subscriptions.expireInTx).toHaveBeenCalledTimes(1);
      expect((subscriptions.expireInTx.mock.calls[0] as unknown[])[1]).toMatchObject({ id: TENANT_ID });
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Renewal reminder job ──
function reminderJob(subs: TenantSubscription[], tenants: Tenant[], handled: number[] = []) {
  const created: Record<string, unknown>[] = [];
  const outbox: unknown[][] = [];
  const sent: { subject: string; to: string; data?: Record<string, unknown> }[] = [];
  const tx = {
    renewalReminder: {
      findMany: async () => handled.map((daysBefore) => ({ daysBefore })),
      create: async ({ data }: { data: Record<string, unknown> }) => created.push(data),
      // Review C-M7: the reminder row is claimed first (SENDING), then updated with the delivery outcome.
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(created[created.length - 1]!, data),
    },
    user: { findFirst: async () => ({ email: 'admin@acme.test' }) },
    // P9-B2: the reminder is also queued for the notification pipeline (Org Admins, in-app + push)
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('outbox_events')) outbox.push(values);
      return 1;
    },
  };
  const prisma = {
    withPlatform: async (fn: (tx: unknown) => unknown) => fn({ tenantSubscription: { findMany: async () => subs } }),
    withTenant: async (_id: string, fn: (tx: unknown) => unknown) => fn(tx),
    client: { tenant: { findMany: async () => tenants } },
  };
  const subscriptions = { billingPolicy: async () => ({ renewalReminderDays: [30, 15, 7, 1], graceDays: 0 }) };
  const notifier = { send: vi.fn(async (m: { subject: string; to: string }) => void sent.push(m)) };
  return {
    job: new RenewalReminderJob(prisma as never, subscriptions as never, notifier),
    created,
    sent,
    notifier,
    outbox,
  };
}

describe('billing.renewal-reminders job', () => {
  afterEach(() => vi.useRealTimers());

  it('the 09:00 IST scheduled run on D-30 sends the 30-day reminder to the organization contact', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T03:30:00.000Z')); // 09:00 IST, D-30 of 31 Jan
    const { job, created, sent, outbox } = reminderJob([sub()], [tenant()]);
    const r = await job.run({ asOf: '2027-01-01', asOfFixed: false, trigger: 'SCHEDULE' });
    expect(r).toMatchObject({ sent: 1, skipped: 0, failed: 0 });
    // P9-B2: one pipeline request to the Org Admins, in-app + push, deduplicated per reminder
    expect(outbox).toHaveLength(1);
    expect(JSON.parse(outbox[0]!.at(-1) as string)).toMatchObject({
      templateKey: 'subscription.expiring',
      recipients: { audience: 'ADMINS' },
      channels: ['IN_APP', 'PUSH'],
      data: { daysLeft: 30, periodEnd: '2027-01-31' },
    });
    expect(created[0]).toMatchObject({ daysBefore: 30, status: 'SENT', recipient: 'billing@acme.test' });
    expect(sent[0]).toMatchObject({ to: 'billing@acme.test', data: { daysBefore: 30, periodEnd: '2027-01-31' } });
    expect(sent[0]!.subject).toContain('30 days');
  });

  it('a run just before IST midnight of D-30 sends nothing (organization day, not server UTC day)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T18:29:00.000Z')); // 31 Dec 23:59 IST = D-31
    const { job, created } = reminderJob([sub()], [tenant()]);
    await job.run({ asOf: '2026-12-31', asOfFixed: false, trigger: 'SCHEDULE' });
    expect(created).toHaveLength(0);
  });

  it('falls back to the first user e-mail without a contact; delivery failure → FAILED row, no exception', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-24T03:30:00.000Z'));
    const { job, created, notifier } = reminderJob([sub()], [tenant({ contactEmail: null })], [30, 15]);
    notifier.send.mockRejectedValueOnce(new Error('smtp down'));
    const r = await job.run({ asOf: '2027-01-24', asOfFixed: false, trigger: 'SCHEDULE' });
    expect(created[0]).toMatchObject({ daysBefore: 7, status: 'FAILED', recipient: 'admin@acme.test' });
    expect(r).toMatchObject({ failed: 1, sent: 0 });
  });

  it('archived organizations get no reminders', async () => {
    const { job, created } = reminderJob([sub()], [tenant({ status: 'ARCHIVED' })]);
    await job.run(at('2027-01-01'));
    expect(created).toHaveLength(0);
  });

  /**
   * BUG (wrong "days left" in the e-mail): after a missed run, or for a period shorter than the offset (7-day trial),
   * the catch-up reminder says "ends in 7 days" although the period ends in fewer days. The subject is built from the
   * reminder offset (d.send) instead of the real number of days to the end.
   */
  it('a catch-up reminder states the real number of days left (trial created 5 days before its end)', async () => {
    const { job, sent } = reminderJob(
      [sub({ status: 'TRIAL', startDate: d('2027-01-02'), endDate: d('2027-01-07'), paymentStatus: 'NOT_REQUIRED' })],
      [tenant({ status: 'TRIAL' })],
    );
    await job.run(at('2027-01-02')); // 5 days before 7 Jan
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toContain('5 days');
  });
});
