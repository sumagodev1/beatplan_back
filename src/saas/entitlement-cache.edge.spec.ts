/* eslint-disable @typescript-eslint/require-await -- async test doubles mirror the Prisma API */
/**
 * Phase 3 test-engineer: EntitlementService cache (keyed by tenants.entitlement_version + max age), subscription
 * activity in the organization's time zone, and the error codes of checkEntitlement / assertEnabled /
 * assertWithinLimit. Persistence is mocked; resolution is the real resolveEntitlements.
 */
import { EntitlementService } from './entitlement.service.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

type World = {
  catalogue: { key: string; kind: string; isActive: boolean }[];
  plan: { featureKey: string; enabled: boolean; limitValue: number | null }[];
  addons: { quantity: number; addon: { featureKey: string; kind: string; limitIncrement: number | null } }[];
  overrides: { featureKey: string; enabled: boolean | null; limitValue: number | null; unlimited: boolean }[];
  sub: { id: string; status: string; planId: string; endDate: Date; trialEndsOn: Date | null } | null;
  policy: unknown;
  /** Organization module switches that are off (P7-B2) */
  moduleOff: string[];
};

function setup(w: Partial<World> = {}) {
  const world: World = {
    catalogue: [
      { key: 'visits', kind: 'MODULE', isActive: true },
      { key: 'customers', kind: 'MODULE', isActive: true },
      { key: 'custom_domain', kind: 'FEATURE', isActive: true },
      { key: 'max_users', kind: 'LIMIT', isActive: true },
      { key: 'max_hierarchy_levels', kind: 'LIMIT', isActive: true },
      { key: 'storage_gb', kind: 'LIMIT', isActive: true },
      { key: 'api_calls_per_day', kind: 'LIMIT', isActive: true },
    ],
    plan: [
      { featureKey: 'visits', enabled: true, limitValue: null },
      { featureKey: 'max_users', enabled: true, limitValue: 10 },
      { featureKey: 'max_hierarchy_levels', enabled: true, limitValue: 3 },
      { featureKey: 'storage_gb', enabled: true, limitValue: 5 },
    ],
    addons: [],
    overrides: [],
    sub: { id: 's', status: 'ACTIVE', planId: 'p', endDate: day('2027-01-31'), trialEndsOn: null },
    policy: { renewalReminderDays: [30], graceDays: 0 },
    moduleOff: [],
    ...w,
  };
  const loads = { n: 0 };
  const tx = {
    featureCatalogue: { findMany: async () => world.catalogue },
    tenantSubscription: { findFirst: async () => world.sub },
    tenantEntitlementOverride: { findMany: async () => world.overrides },
    planEntitlement: { findMany: async () => world.plan },
    tenantSubscriptionAddon: { findMany: async () => world.addons },
    tenantModuleSetting: { findMany: async () => world.moduleOff.map((moduleKey) => ({ moduleKey })) },
  };
  const prisma = {
    withTenant: async (_id: string, fn: (t: unknown) => unknown) => {
      loads.n++;
      return fn(tx);
    },
    client: {
      platformSetting: { findUnique: async () => ({ value: world.policy }) },
      tenant: { findUnique: async () => ({ id: TENANT, entitlementVersion: 1, timezone: 'Asia/Kolkata' }) },
    },
  };
  const svc = new EntitlementService(prisma as never);
  return { svc, world, loads };
}

const ref = (version = 1, timezone = 'Asia/Kolkata') => ({ id: TENANT, entitlementVersion: version, timezone });

describe('EntitlementService cache', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-10T06:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('serves repeated checks of the same entitlement_version from the cache', async () => {
    const { svc, loads } = setup();
    await svc.checkEntitlement(ref(1), 'visits');
    await svc.checkEntitlement(ref(1), 'customers');
    await svc.enabledModules(ref(1));
    expect(loads.n).toBe(1);
  });

  it('a new entitlement_version (any subscription / add-on / override change) reloads at once', async () => {
    const { svc, world, loads } = setup();
    expect((await svc.checkEntitlement(ref(1), 'visits')).allowed).toBe(true);
    world.overrides = [{ featureKey: 'visits', enabled: false, limitValue: null, unlimited: false }];
    expect((await svc.checkEntitlement(ref(1), 'visits')).allowed).toBe(true); // same version → cached
    expect(await svc.checkEntitlement(ref(2), 'visits')).toMatchObject({ allowed: false, code: 'MODULE_NOT_ENABLED' });
    expect(loads.n).toBe(2);
  });

  it('a cached entry older than 5 minutes is reloaded even without a version change', async () => {
    const { svc, world, loads } = setup();
    await svc.checkEntitlement(ref(1), 'visits');
    world.plan = world.plan.filter((p) => p.featureKey !== 'visits');
    vi.setSystemTime(new Date('2027-01-10T06:04:59.000Z'));
    expect((await svc.checkEntitlement(ref(1), 'visits')).allowed).toBe(true);
    vi.setSystemTime(new Date('2027-01-10T06:05:01.000Z'));
    expect((await svc.checkEntitlement(ref(1), 'visits')).allowed).toBe(false);
    expect(loads.n).toBe(2);
  });

  it('invalidate() drops the entry', async () => {
    const { svc, loads } = setup();
    await svc.snapshot(ref(1));
    svc.invalidate(TENANT);
    await svc.snapshot(ref(1));
    expect(loads.n).toBe(2);
  });

  it('a tenant id string is resolved to the current row (version from the database)', async () => {
    const { svc } = setup();
    expect(await svc.enabledModules(TENANT)).toEqual(['visits']);
  });
});

describe('subscription activity in the organization time zone (end date + grace days)', () => {
  afterEach(() => vi.useRealTimers());

  it('active through the last day in IST; inactive from IST midnight after it (18:30 UTC)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { svc } = setup();
    vi.setSystemTime(new Date('2027-01-31T18:29:00.000Z')); // 31 Jan 23:59 IST
    expect((await svc.snapshot(ref(1))).subscriptionActive).toBe(true);
    vi.setSystemTime(new Date('2027-01-31T18:30:00.000Z')); // 1 Feb 00:00 IST
    expect((await svc.snapshot(ref(1))).subscriptionActive).toBe(false);
    expect(await svc.checkEntitlement(ref(1), 'visits')).toMatchObject({
      allowed: false,
      code: 'SUBSCRIPTION_EXPIRED',
    });
    expect(await svc.enabledModules(ref(1))).toEqual([]);
    // Same instant for a UTC organization: still 31 Jan → active.
    expect((await svc.snapshot(ref(1, 'UTC'))).subscriptionActive).toBe(true);
  });

  it('grace days extend activity day by day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { svc } = setup({ policy: { renewalReminderDays: [30], graceDays: 2 } });
    vi.setSystemTime(new Date('2027-02-02T12:00:00.000Z')); // 2 Feb IST = end + 2
    expect((await svc.snapshot(ref(1))).subscriptionActive).toBe(true);
    vi.setSystemTime(new Date('2027-02-03T12:00:00.000Z'));
    expect((await svc.snapshot(ref(1))).subscriptionActive).toBe(false);
  });

  it.each(['EXPIRED', 'CANCELLED'])('%s subscription → nothing enabled', async (status) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-10T06:00:00.000Z'));
    const { svc } = setup({ sub: { id: 's', status, planId: 'p', endDate: day('2027-12-31'), trialEndsOn: null } });
    await expect(svc.assertEnabled(ref(1), 'visits')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_EXPIRED',
      details: { key: 'visits', upgradeHint: false },
    });
  });

  it('no subscription at all → SUBSCRIPTION_EXPIRED', async () => {
    const { svc } = setup({ sub: null });
    expect(await svc.checkEntitlement(ref(1), 'visits')).toMatchObject({ code: 'SUBSCRIPTION_EXPIRED' });
  });

  it('an unparsable billing policy falls back to the default (graceDays 0)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-02-01T06:00:00.000Z'));
    const { svc } = setup({ policy: { graceDays: 'lots' } });
    expect((await svc.snapshot(ref(1))).subscriptionActive).toBe(false);
  });
});

describe('checkEntitlement / assertEnabled / assertWithinLimit codes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-10T06:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('MODULE / FEATURE / UNKNOWN keys', async () => {
    const { svc } = setup();
    await expect(svc.assertEnabled(ref(1), 'customers')).rejects.toMatchObject({
      code: 'MODULE_NOT_ENABLED',
      details: { key: 'customers', upgradeHint: true },
    });
    await expect(svc.assertEnabled(ref(1), 'custom_domain')).rejects.toMatchObject({ code: 'FEATURE_NOT_INCLUDED' });
    await expect(svc.assertEnabled(ref(1), 'no_such_key')).rejects.toMatchObject({ code: 'ENTITLEMENT_NOT_AVAILABLE' });
    await expect(svc.assertEnabled(ref(1), 'visits')).resolves.toBeUndefined();
  });

  it('LIMIT: 0 means not allowed (QUOTA_EXCEEDED), null means unlimited', async () => {
    const { svc } = setup({
      overrides: [{ featureKey: 'storage_gb', enabled: null, limitValue: null, unlimited: true }],
    });
    expect(await svc.checkEntitlement(ref(1), 'api_calls_per_day')).toMatchObject({
      kind: 'LIMIT',
      allowed: false,
      limit: 0,
      code: 'QUOTA_EXCEEDED',
    });
    expect(await svc.checkEntitlement(ref(1), 'storage_gb')).toMatchObject({ allowed: true, limit: null });
  });

  /**
   * BUG: checkEntitlement reads `e.limits[key] ?? 0`, so an UNLIMITED limit (null — ENTERPRISE max_users, or an
   * "unlimited" override) becomes 0 → allowed:false / QUOTA_EXCEEDED, and assertWithinLimit refuses every new user.
   */
  it('an unlimited max_users (plan null) allows any number of users', async () => {
    const { svc } = setup({ plan: [{ featureKey: 'max_users', enabled: true, limitValue: null }] });
    expect(await svc.checkEntitlement(ref(1), 'max_users')).toMatchObject({ allowed: true, limit: null });
    await expect(svc.assertWithinLimit(ref(1), 'max_users', 10_000, 1)).resolves.toBeUndefined();
  });

  it.each([
    ['max_users', 'USER_LIMIT_EXCEEDED', 10],
    ['max_hierarchy_levels', 'HIERARCHY_LIMIT_EXCEEDED', 3],
    ['storage_gb', 'STORAGE_LIMIT_EXCEEDED', 5],
    ['api_calls_per_day', 'QUOTA_EXCEEDED', 0],
  ])('%s over the limit → %s with limit / used / requested', async (key, code, limit) => {
    const { svc } = setup();
    await expect(svc.assertWithinLimit(ref(1), key, limit, 1)).rejects.toMatchObject({
      code,
      details: { key, limit, used: limit, requested: 1, upgradeHint: true },
    });
  });

  it('exactly at the edge: used + adding = limit is allowed, one more is not', async () => {
    const { svc } = setup();
    await expect(svc.assertWithinLimit(ref(1), 'max_users', 9, 1)).resolves.toBeUndefined();
    await expect(svc.assertWithinLimit(ref(1), 'max_users', 10, 1)).rejects.toMatchObject({
      code: 'USER_LIMIT_EXCEEDED',
    });
    await expect(svc.assertWithinLimit(ref(1), 'max_users', 8, 3)).rejects.toMatchObject({
      details: { requested: 3 },
    });
  });

  it('add-ons × quantity raise the limit; an override wins last', async () => {
    const addons = [{ quantity: 3, addon: { featureKey: 'max_users', kind: 'LIMIT', limitIncrement: 10 } }];
    const a = setup({ addons });
    await expect(a.svc.assertWithinLimit(ref(1), 'max_users', 39, 1)).resolves.toBeUndefined();
    await expect(a.svc.assertWithinLimit(ref(1), 'max_users', 40, 1)).rejects.toMatchObject({ details: { limit: 40 } });
    const b = setup({
      addons,
      overrides: [{ featureKey: 'max_users', enabled: null, limitValue: 12, unlimited: false }],
    });
    await expect(b.svc.assertWithinLimit(ref(1), 'max_users', 12, 1)).rejects.toMatchObject({ details: { limit: 12 } });
  });

  it('a non-LIMIT key used as a limit → ENTITLEMENT_NOT_AVAILABLE; expired subscription → SUBSCRIPTION_EXPIRED', async () => {
    const { svc } = setup();
    await expect(svc.assertWithinLimit(ref(1), 'visits', 0)).rejects.toMatchObject({
      code: 'ENTITLEMENT_NOT_AVAILABLE',
    });
    const e = setup({
      sub: { id: 's', status: 'EXPIRED', planId: 'p', endDate: day('2027-12-31'), trialEndsOn: null },
    });
    await expect(e.svc.assertWithinLimit(ref(1), 'max_users', 0)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_EXPIRED',
    });
  });
});

describe('organization module switches (P7-B2)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-10T06:00:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('a switched-off module of the plan answers MODULE_NOT_ENABLED; subscription modules keep it', async () => {
    const { svc } = setup({ moduleOff: ['visits'] });
    expect(await svc.checkEntitlement(ref(1), 'visits')).toMatchObject({ allowed: false, code: 'MODULE_NOT_ENABLED' });
    expect(await svc.enabledModules(ref(1))).toEqual([]);
    expect(await svc.subscriptionModules(ref(1))).toEqual(['visits']);
    const snap = await svc.snapshot(ref(1));
    expect(snap.orgDisabled).toEqual(['visits']);
    expect(snap.subscriptionModules).toMatchObject({ visits: true, customers: false });
  });

  it('a switch never turns on a module outside the plan', async () => {
    const { svc } = setup({ moduleOff: ['customers'] });
    expect((await svc.snapshot(ref(1))).orgDisabled).toEqual([]);
    expect(await svc.enabledModules(ref(1))).toEqual(['visits']);
  });
});
