import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { EntitlementService } from '../saas/entitlement.service.js';
import { AuthzService, type TenantRef } from './authz.service.js';
import type { Catalogue, CatalogueEntry, PermissionCatalogueService } from './catalogue.service.js';

/**
 * Unit tests of the effective-authorization resolver (PHASE4_CONTRACT §2, §4, §5, §7): multi-role union, granted
 * channel = confirmed ∩ calculated, broadest scope, non-granting role states, modules / subscription, cache keys.
 */
const entry = (key: string, channel: string, moduleKey: string | null = null, isActive = true): CatalogueEntry => ({
  key,
  groupKey: key.split('.')[0]!,
  moduleKey,
  labels: { en: key },
  descriptionLabels: {},
  channel: channel as CatalogueEntry['channel'],
  sensitive: false,
  isActive,
  sortOrder: 0,
});
const ENTRIES = [
  entry('portal.mobile.access', 'MOBILE'),
  entry('portal.org.access', 'WEB'),
  entry('employee.record.view', 'WEB'),
  entry('visit.record.create', 'MOBILE', 'visits'),
  entry('visit.record.view', 'BOTH', 'visits'),
  entry('task.record.execute', 'MOBILE', 'tasks'),
  entry('gps.live.view', 'BOTH', 'gps_tracking'),
  entry('old.retired.key', 'WEB', null, false),
  entry('platform.tenant.view', 'PLATFORM'),
];
const CAT: Catalogue = { version: 1, groups: [], entries: ENTRIES, byKey: new Map(ENTRIES.map((e) => [e.key, e])) };

type RoleRow = {
  id: string;
  key: string;
  name: string;
  status: string;
  dataScope: string;
  policyPriority: number;
  confirmedChannel: string | null;
  permissionKeys: string[];
  deletedAt: Date | null;
};
const role = (key: string, o: Partial<RoleRow>): RoleRow => ({
  id: `id-${key}`,
  key,
  name: key,
  status: 'ACTIVE',
  dataScope: 'OWN',
  policyPriority: 0,
  confirmedChannel: null,
  permissionKeys: [],
  deletedAt: null,
  ...o,
});

function setup(roles: RoleRow[], opts: { modules?: string[]; subscriptionActive?: boolean } = {}) {
  const state = {
    roles,
    modules: opts.modules ?? ['visits', 'tasks', 'gps_tracking'],
    subscriptionActive: opts.subscriptionActive ?? true,
    resolves: 0,
  };
  const tx = {
    userRole: { findMany: vi.fn(() => Promise.resolve(state.roles.map((r) => ({ roleId: r.id })))) },
    role: {
      findMany: vi.fn(({ where }: { where: { id: { in: string[] }; status: { in: string[] } } }) =>
        Promise.resolve(
          state.roles
            .filter((r) => where.id.in.includes(r.id) && !r.deletedAt && where.status.in.includes(r.status))
            .sort((a, b) => a.key.localeCompare(b.key)),
        ),
      ),
    },
  };
  const prisma = {
    withTenant: vi.fn((_t: string, fn: (t: typeof tx) => unknown) => {
      state.resolves++;
      return Promise.resolve(fn(tx));
    }),
  } as unknown as PrismaService;
  const catalogue = {
    load: () => Promise.resolve(CAT),
    loadTx: () => Promise.resolve(CAT),
  } as unknown as PermissionCatalogueService;
  const entitlements = {
    snapshot: () =>
      Promise.resolve({
        entitlements: {
          modules: Object.fromEntries(state.modules.map((m) => [m, true])),
          features: {},
          limits: {},
        },
        subscriptionActive: state.subscriptionActive,
      }),
  } as unknown as EntitlementService;
  return { svc: new AuthzService(prisma, catalogue, entitlements), state, tx };
}

const T = (o: Partial<TenantRef> = {}): TenantRef => ({
  id: 'tenant-1',
  authzVersion: 1,
  entitlementVersion: 1,
  timezone: 'Asia/Kolkata',
  ...o,
});

describe('AuthzService.resolve — multi-role union (M.2 #12)', () => {
  it('permissions ∪, channels ∪ (WEB role + MOBILE role ⇒ WEB + MOBILE), broadest scope, roles in key order', async () => {
    const { svc, tx } = setup([
      role('WEB_R', {
        confirmedChannel: 'WEB',
        dataScope: 'REPORTING_SUBTREE',
        permissionKeys: ['portal.org.access', 'employee.record.view'],
      }),
      role('MOB_R', {
        confirmedChannel: 'MOBILE',
        dataScope: 'OWN',
        permissionKeys: ['portal.mobile.access', 'visit.record.create'],
      }),
    ]);
    const a = await svc.resolve(tx as never, T(), 'u1');
    expect([...a.permissions].sort()).toEqual([
      'employee.record.view',
      'portal.mobile.access',
      'portal.org.access',
      'visit.record.create',
    ]);
    expect(a.channels).toEqual(['WEB', 'MOBILE']);
    expect(a.dataScope).toBe('REPORTING_SUBTREE');
    expect(a.roles.map((r) => r.key)).toEqual(['MOB_R', 'WEB_R']);
    expect(a.authzVersion).toBe(1);
  });

  it('scope breadth: ORG > TERRITORY_SUBTREE > REPORTING_SUBTREE > OWN, whatever the role order', async () => {
    for (const [scopes, expected] of [
      [['OWN', 'TERRITORY_SUBTREE', 'REPORTING_SUBTREE'], 'TERRITORY_SUBTREE'],
      [['ORG', 'OWN'], 'ORG'],
      [['OWN'], 'OWN'],
    ] as const) {
      const { svc, tx } = setup(
        scopes.map((s, i) =>
          role(`R${i}`, { dataScope: s, confirmedChannel: 'WEB', permissionKeys: ['employee.record.view'] }),
        ),
      );
      expect((await svc.resolve(tx as never, T(), 'u')).dataScope).toBe(expected);
    }
  });

  it('DRAFT, PENDING_CHANNEL_CONFIRMATION, INACTIVE and deleted roles grant nothing; RECONFIRMATION_REQUIRED grants', async () => {
    const keys = ['employee.record.view'];
    const { svc, tx } = setup([
      role('DRAFT', { status: 'DRAFT', permissionKeys: keys, dataScope: 'ORG' }),
      role('PEND', {
        status: 'PENDING_CHANNEL_CONFIRMATION',
        permissionKeys: ['portal.mobile.access'],
        dataScope: 'ORG',
      }),
      role('OFF', {
        status: 'INACTIVE',
        confirmedChannel: 'BOTH',
        permissionKeys: ['visit.record.view'],
        dataScope: 'ORG',
      }),
      role('GONE', { confirmedChannel: 'MOBILE', permissionKeys: ['visit.record.create'], deletedAt: new Date() }),
      role('RECON', { status: 'RECONFIRMATION_REQUIRED', confirmedChannel: 'WEB', permissionKeys: keys }),
    ]);
    const a = await svc.resolve(tx as never, T(), 'u');
    expect([...a.permissions]).toEqual(['employee.record.view']);
    expect(a.channels).toEqual(['WEB']);
    expect(a.dataScope).toBe('OWN');
    expect(a.roles.map((r) => r.key)).toEqual(['RECON']);
  });

  it('no role → no permission, no channel, OWN', async () => {
    const { svc, tx } = setup([]);
    const a = await svc.resolve(tx as never, T(), 'u');
    expect(a).toMatchObject({ channels: [], dataScope: 'OWN', roles: [] });
    expect(a.permissions.size).toBe(0);
  });

  it('a RECONFIRMATION_REQUIRED role keeps at most the previous channel (confirmed WEB, now calculates BOTH ⇒ WEB)', async () => {
    const { svc, tx } = setup([
      role('R', {
        status: 'RECONFIRMATION_REQUIRED',
        confirmedChannel: 'WEB',
        permissionKeys: ['employee.record.view', 'visit.record.create'],
      }),
    ]);
    const a = await svc.resolve(tx as never, T(), 'u');
    expect(a.channels).toEqual(['WEB']);
    // new permissions apply at once (§3), even before the channel is reconfirmed
    expect(a.permissions.has('visit.record.create')).toBe(true);
  });

  it('confirmed BOTH but only WEB permissions left ⇒ WEB (granted = confirmed ∩ calculated, review M8)', async () => {
    const { svc, tx } = setup([role('R', { confirmedChannel: 'BOTH', permissionKeys: ['employee.record.view'] })]);
    expect((await svc.resolve(tx as never, T(), 'u')).channels).toEqual(['WEB']);
  });

  it('PLATFORM, inactive and unknown catalogue keys are never effective permissions', async () => {
    const { svc, tx } = setup([
      role('R', {
        confirmedChannel: 'WEB',
        permissionKeys: ['employee.record.view', 'platform.tenant.view', 'old.retired.key', 'no.such.key'],
      }),
    ]);
    expect([...(await svc.resolve(tx as never, T(), 'u')).permissions]).toEqual(['employee.record.view']);
  });
});

describe('AuthzService.resolve — modules and subscription (M.2 #7)', () => {
  const holder = role('R', {
    confirmedChannel: 'BOTH',
    permissionKeys: ['employee.record.view', 'task.record.execute', 'visit.record.view'],
  });

  it('a module not in the plan removes its permissions AND the channel they gave', async () => {
    const { svc, tx } = setup([{ ...holder, permissionKeys: ['employee.record.view', 'task.record.execute'] }], {
      modules: ['visits'],
    });
    const a = await svc.resolve(tx as never, T(), 'u');
    expect([...a.permissions]).toEqual(['employee.record.view']);
    expect(a.channels).toEqual(['WEB']);
  });

  it('inactive subscription: module permissions are not in effect, core ones stay; the channel follows the plan', async () => {
    const { svc, tx } = setup([holder], { subscriptionActive: false });
    const a = await svc.resolve(tx as never, T(), 'u');
    expect([...a.permissions]).toEqual(['employee.record.view']);
    expect(a.channels).toEqual(['WEB', 'MOBILE']);
  });

  it('modules(): plan vs active modules', async () => {
    const { svc } = setup([], { modules: ['visits'], subscriptionActive: false });
    const m = await svc.modules(T());
    expect([...m.plan]).toEqual(['visits']);
    expect([...m.active]).toEqual([]);
    expect(m.on).toBe(false);
  });
});

describe('AuthzService.get — cache keyed by versions (M.2 #18)', () => {
  const r = () => role('R', { confirmedChannel: 'WEB', permissionKeys: ['employee.record.view'] });

  it('same versions → cached; authz, user, entitlement version or subscription flip → re-resolved', async () => {
    const { svc, state } = setup([r()]);
    await svc.get(T(), 'u', 1);
    await svc.get(T(), 'u', 1);
    expect(state.resolves).toBe(1);
    await svc.get(T({ authzVersion: 2 }), 'u', 1);
    expect(state.resolves).toBe(2);
    await svc.get(T({ authzVersion: 2 }), 'u', 2);
    expect(state.resolves).toBe(3);
    await svc.get(T({ authzVersion: 2, entitlementVersion: 5 }), 'u', 2);
    expect(state.resolves).toBe(4);
    state.subscriptionActive = false;
    await svc.get(T({ authzVersion: 2, entitlementVersion: 5 }), 'u', 2);
    expect(state.resolves).toBe(5);
    await svc.get(T({ authzVersion: 2, entitlementVersion: 5 }), 'u', 2);
    expect(state.resolves).toBe(5);
  });

  it('a removed permission is gone after the authz_version bump (never served from a stale entry)', async () => {
    const { svc, state } = setup([r()]);
    expect([...(await svc.get(T(), 'u', 1)).permissions]).toEqual(['employee.record.view']);
    state.roles = [{ ...r(), permissionKeys: ['portal.org.access'] }];
    // without a version bump the cached value is served (bump is what every role change does)
    expect([...(await svc.get(T(), 'u', 1)).permissions]).toEqual(['employee.record.view']);
    expect([...(await svc.get(T({ authzVersion: 2 }), 'u', 1)).permissions]).toEqual(['portal.org.access']);
  });

  it('entries are per tenant and user', async () => {
    const { svc, state } = setup([r()]);
    await svc.get(T(), 'u1', 1);
    await svc.get(T(), 'u2', 1);
    await svc.get(T({ id: 'tenant-2' }), 'u1', 1);
    expect(state.resolves).toBe(3);
  });
});

describe('AuthzService.bump', () => {
  it('increments tenants.authz_version inside the given transaction', async () => {
    const { svc } = setup([]);
    const update = vi.fn(() => Promise.resolve({ id: 't', authzVersion: 8, entitlementVersion: 1, timezone: 'UTC' }));
    const out = await svc.bump({ tenant: { update } } as never, 't');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't' }, data: { authzVersion: { increment: 1 } } }),
    );
    expect(out.authzVersion).toBe(8);
  });
});
