import { enabledModules, resolveEntitlements, withinLimit } from './entitlements.js';

const catalogue = [
  { key: 'visits', kind: 'MODULE', isActive: true },
  { key: 'gps_tracking', kind: 'MODULE', isActive: true },
  { key: 'sso', kind: 'MODULE', isActive: true },
  { key: 'retired', kind: 'MODULE', isActive: false },
  { key: 'max_users', kind: 'LIMIT', isActive: true },
  { key: 'storage_gb', kind: 'LIMIT', isActive: true },
  { key: 'white_label', kind: 'FEATURE', isActive: true },
];
const plan = [
  { featureKey: 'visits', enabled: true, limitValue: null },
  { featureKey: 'retired', enabled: true, limitValue: null },
  { featureKey: 'max_users', enabled: true, limitValue: 25 },
  { featureKey: 'storage_gb', enabled: true, limitValue: null },
];

describe('entitlement resolution: plan → add-ons → overrides', () => {
  it('plan only: missing modules are off, missing limits are 0, inactive catalogue keys are ignored', () => {
    const e = resolveEntitlements(catalogue, plan, [], []);
    expect(e.modules).toEqual({ visits: true, gps_tracking: false, sso: false });
    expect(e.limits).toEqual({ max_users: 25, storage_gb: null });
    expect(e.features).toEqual({ white_label: false });
  });
  it('add-ons enable modules and add to limits (× quantity); unlimited stays unlimited', () => {
    const e = resolveEntitlements(
      catalogue,
      plan,
      [
        { featureKey: 'gps_tracking', kind: 'MODULE', limitIncrement: null, quantity: 1 },
        { featureKey: 'max_users', kind: 'LIMIT', limitIncrement: 10, quantity: 2 },
        { featureKey: 'storage_gb', kind: 'LIMIT', limitIncrement: 10, quantity: 1 },
      ],
      [],
    );
    expect(e.modules.gps_tracking).toBe(true);
    expect(e.limits.max_users).toBe(45);
    expect(e.limits.storage_gb).toBeNull();
  });
  it('Super Admin overrides win last (disable a plan module, set or lift a limit)', () => {
    const e = resolveEntitlements(
      catalogue,
      plan,
      [{ featureKey: 'max_users', kind: 'LIMIT', limitIncrement: 10, quantity: 1 }],
      [
        { featureKey: 'visits', enabled: false, limitValue: null, unlimited: false },
        { featureKey: 'max_users', enabled: null, limitValue: 5, unlimited: false },
        { featureKey: 'storage_gb', enabled: null, limitValue: null, unlimited: true },
        { featureKey: 'white_label', enabled: true, limitValue: null, unlimited: false },
        { featureKey: 'unknown', enabled: true, limitValue: null, unlimited: false },
      ],
    );
    expect(e.modules.visits).toBe(false);
    expect(e.limits.max_users).toBe(5);
    expect(e.limits.storage_gb).toBeNull();
    expect(e.features.white_label).toBe(true);
    expect(enabledModules(e)).toEqual([]);
  });
  it('withinLimit: null = unlimited, undefined (unknown key) = not allowed', () => {
    expect(withinLimit(null, 1_000_000)).toBe(true);
    expect(withinLimit(10, 9)).toBe(true);
    expect(withinLimit(10, 10)).toBe(false);
    expect(withinLimit(undefined, 0)).toBe(false);
  });
});
