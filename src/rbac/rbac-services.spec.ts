import { describe, expect, it, vi } from 'vitest';
import { RequestContext } from '../common/context/request-context.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { EntitlementService } from '../saas/entitlement.service.js';
import type { AuthzService } from './authz.service.js';
import {
  calculateChannel,
  type Catalogue,
  type CatalogueEntry,
  isTenantPermission,
  PermissionCatalogueService,
  unavailableReason,
} from './catalogue.service.js';
import { DisclosureService } from './disclosure.service.js';
import { GatesService } from './gates.service.js';
import { NavigationService } from './navigation.service.js';
import { PermissionsService } from './permissions.service.js';
import { RoleChannelsService } from './role-channels.service.js';
import { ScopeService } from './scope.service.js';

const e = (key: string, channel: string, moduleKey: string | null = null, o: Partial<CatalogueEntry> = {}) =>
  ({
    key,
    groupKey: key.split('.')[0]!,
    moduleKey,
    labels: { en: key },
    descriptionLabels: { en: `${key} description` },
    channel,
    sensitive: false,
    isActive: true,
    sortOrder: 0,
    ...o,
  }) as CatalogueEntry;
const ENTRIES = [
  e('employee.record.view', 'WEB'),
  e('portal.mobile.access', 'MOBILE'),
  e('visit.record.create', 'MOBILE', 'visits'),
  e('visit.record.view', 'BOTH', 'visits'),
  e('task.record.execute', 'MOBILE', 'tasks'),
  e('employee.old.key', 'WEB', null, { isActive: false }),
  e('platform.tenant.view', 'PLATFORM'),
];
const CAT: Catalogue = {
  version: 3,
  groups: [
    { key: 'employee', labels: { en: 'Employees' }, sortOrder: 1 },
    { key: 'visit', labels: { en: 'Visits' }, sortOrder: 2 },
    { key: 'platform', labels: { en: 'Platform' }, sortOrder: 3 },
    { key: 'empty', labels: { en: 'Empty' }, sortOrder: 4 },
    { key: 'portal', labels: { en: 'Portal' }, sortOrder: 0 },
    { key: 'task', labels: { en: 'Tasks' }, sortOrder: 5 },
  ],
  entries: ENTRIES,
  byKey: new Map(ENTRIES.map((x) => [x.key, x])),
};

describe('catalogue helpers (F.6)', () => {
  it('unavailableReason: module missing → MODULE_NOT_ENABLED; core keys and null module sets are selectable', () => {
    const visits = CAT.byKey.get('visit.record.view')!;
    expect(unavailableReason(visits, new Set(['tasks']))).toBe('MODULE_NOT_ENABLED');
    expect(unavailableReason(visits, new Set(['visits']))).toBeNull();
    expect(unavailableReason(visits, null)).toBeNull();
    expect(unavailableReason(CAT.byKey.get('employee.record.view')!, new Set())).toBeNull();
  });
  it('isTenantPermission: active, never PLATFORM, never unknown', () => {
    expect(isTenantPermission(CAT.byKey.get('employee.record.view'))).toBe(true);
    expect(isTenantPermission(CAT.byKey.get('employee.old.key'))).toBe(false);
    expect(isTenantPermission(CAT.byKey.get('platform.tenant.view'))).toBe(false);
    expect(isTenantPermission(undefined)).toBe(false);
  });
  it('calculateChannel ignores unknown / inactive / PLATFORM-on-tenant / unselectable keys', () => {
    expect(calculateChannel(CAT, ['employee.record.view', 'visit.record.create'], new Set(['visits']))).toBe('BOTH');
    expect(calculateChannel(CAT, ['employee.record.view', 'visit.record.create'], new Set())).toBe('WEB');
    expect(calculateChannel(CAT, ['employee.old.key', 'nope.no.no'], null)).toBe('NONE');
    expect(calculateChannel(CAT, ['portal.mobile.access', 'platform.tenant.view'], null)).toBe('MOBILE');
    // platform templates: any PLATFORM key forces WEB (M.2 #11)
    expect(calculateChannel(CAT, ['portal.mobile.access', 'platform.tenant.view'], null, { allowPlatform: true })).toBe(
      'WEB',
    );
  });
});

describe('PermissionCatalogueService.load (cache)', () => {
  const rows = [
    { ...e('employee.record.view', 'WEB'), catalogueVersion: 2, labels: null, descriptionLabels: 'x' },
    { ...e('visit.record.view', 'BOTH', 'visits'), catalogueVersion: 5 },
  ];
  it('reads once, maps rows, version = max catalogue_version, non-object labels → {}', async () => {
    const findMany = vi.fn(() => Promise.resolve(rows));
    const groups = vi.fn(() => Promise.resolve([{ key: 'employee', labels: { en: 'E' }, sortOrder: 1 }]));
    const svc = new PermissionCatalogueService({
      client: { permissionCatalogue: { findMany }, permissionGroup: { findMany: groups } },
    } as unknown as PrismaService);
    const c = await svc.load();
    await svc.load();
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(c.version).toBe(5);
    expect(c.byKey.get('employee.record.view')).toMatchObject({ labels: {}, descriptionLabels: {} });
    svc.invalidate();
    await svc.load();
    expect(findMany).toHaveBeenCalledTimes(2);
  });
  it('a failed read is not cached (the next call retries)', async () => {
    let fail = true;
    const findMany = vi.fn(() => (fail ? Promise.reject(new Error('db down')) : Promise.resolve(rows)));
    const svc = new PermissionCatalogueService({
      client: { permissionCatalogue: { findMany }, permissionGroup: { findMany: () => Promise.resolve([]) } },
    } as unknown as PrismaService);
    await expect(svc.load()).rejects.toThrow('db down');
    fail = false;
    await expect(svc.load()).resolves.toMatchObject({ version: 5 });
  });
});

describe('PermissionsService.list (GET /admin/permissions)', () => {
  it('groups in catalogue order; PLATFORM / inactive never listed; empty groups dropped; module keys unselectable', async () => {
    const svc = new PermissionsService(
      { load: () => Promise.resolve(CAT) } as unknown as PermissionCatalogueService,
      { enabledModules: () => Promise.resolve(['visits']) } as unknown as EntitlementService,
    );
    const r = await svc.list('t');
    expect(r.catalogueVersion).toBe(3);
    expect(r.groups.map((g) => g.key)).toEqual(['employee', 'visit', 'portal', 'task']);
    const all = r.groups.flatMap((g) => g.permissions);
    expect(all.map((p) => p.key)).not.toContain('platform.tenant.view');
    expect(all.map((p) => p.key)).not.toContain('employee.old.key');
    expect(all.find((p) => p.key === 'task.record.execute')).toMatchObject({
      selectable: false,
      unavailableReason: 'MODULE_NOT_ENABLED',
      moduleKey: 'tasks',
    });
    expect(all.find((p) => p.key === 'visit.record.view')).toMatchObject({
      selectable: true,
      unavailableReason: null,
      channel: 'BOTH',
      descriptionLabels: { en: 'visit.record.view description' },
    });
  });
  it('inactive subscription (no enabled module): every module permission is unselectable', async () => {
    const svc = new PermissionsService(
      { load: () => Promise.resolve(CAT) } as unknown as PermissionCatalogueService,
      { enabledModules: () => Promise.resolve([]) } as unknown as EntitlementService,
    );
    const all = (await svc.list('t')).groups.flatMap((g) => g.permissions);
    expect(all.filter((p) => p.moduleKey).every((p) => !p.selectable)).toBe(true);
    expect(all.filter((p) => !p.moduleKey).every((p) => p.selectable)).toBe(true);
  });
});

// ───────────────────────────── Role channels after a plan / module change (review M8) ─────────────────────────────

type R = {
  id: string;
  key: string;
  status: string;
  calculatedChannel: string;
  confirmedChannel: string | null;
  permissionKeys: string[];
  version: number;
};
function recalcSetup(roles: R[]) {
  const updates: { id: string; data: Record<string, unknown> }[] = [];
  const versions: Record<string, unknown>[] = [];
  const tx = {
    role: {
      findMany: vi.fn(() => Promise.resolve(roles)),
      update: vi.fn(({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        updates.push({ id: where.id, data });
        const r = roles.find((x) => x.id === where.id)!;
        return Promise.resolve({ ...r, ...data, version: r.version + 1 });
      }),
    },
    roleVersion: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => Promise.resolve(versions.push(data))),
    },
  };
  const audit = { record: vi.fn(() => Promise.resolve(undefined)) };
  const authz = {
    bump: vi.fn(() => Promise.resolve({ id: 't', authzVersion: 2, entitlementVersion: 1, timezone: 'UTC' })),
    revokeLostChannelSessions: vi.fn(() => Promise.resolve(4)),
  };
  const svc = new RoleChannelsService(
    { load: () => Promise.resolve(CAT) } as unknown as PermissionCatalogueService,
    authz as unknown as AuthzService,
    audit,
  );
  return { svc, tx, updates, versions, audit, authz };
}
const role = (key: string, o: Partial<R>): R => ({
  id: key,
  key,
  status: 'ACTIVE',
  calculatedChannel: 'BOTH',
  confirmedChannel: 'BOTH',
  permissionKeys: [],
  version: 1,
  ...o,
});

describe('RoleChannelsService.recalculate (plan / module change)', () => {
  const both = ['employee.record.view', 'visit.record.create'];

  it('module removed: ACTIVE role whose channel changed → RECONFIRMATION_REQUIRED, history actor null, sessions revoked', async () => {
    const s = recalcSetup([role('VIS', { permissionKeys: both })]);
    const out = await s.svc.recalculate(s.tx as never, 't', new Set(), 'Pause visits');
    expect(out).toEqual({ roles: 1, revokedSessions: 4 });
    expect(s.updates[0]!.data).toMatchObject({ calculatedChannel: 'WEB', status: 'RECONFIRMATION_REQUIRED' });
    expect(s.versions[0]).toMatchObject({ action: 'channel_recalculated', actorUserId: null, reason: 'Pause visits' });
    expect(s.audit.record).toHaveBeenCalledWith(
      s.tx,
      expect.objectContaining({ action: 'role.channel_recalculated', actorUserId: null }),
    );
    expect(s.authz.bump).toHaveBeenCalledTimes(1);
    expect(s.authz.revokeLostChannelSessions).toHaveBeenCalledWith(
      s.tx,
      expect.anything(),
      { allUsers: true },
      expect.any(Date),
      new Set(),
    );
  });

  it('module back: RECONFIRMATION_REQUIRED role equal to its confirmed channel again → ACTIVE', async () => {
    const s = recalcSetup([
      role('VIS', { status: 'RECONFIRMATION_REQUIRED', calculatedChannel: 'WEB', permissionKeys: both }),
    ]);
    await s.svc.recalculate(s.tx as never, 't', new Set(['visits']), 'Resume');
    expect(s.updates[0]!.data).toMatchObject({ calculatedChannel: 'BOTH', status: 'ACTIVE' });
  });

  it('RECONFIRMATION_REQUIRED still different from confirmed → stays RECONFIRMATION_REQUIRED', async () => {
    const s = recalcSetup([
      role('R', {
        status: 'RECONFIRMATION_REQUIRED',
        confirmedChannel: 'WEB',
        calculatedChannel: 'BOTH',
        permissionKeys: ['portal.mobile.access', 'task.record.execute'],
      }),
    ]);
    await s.svc.recalculate(s.tx as never, 't', new Set(), 'x');
    expect(s.updates[0]!.data).toMatchObject({ calculatedChannel: 'MOBILE', status: 'RECONFIRMATION_REQUIRED' });
  });

  it('DRAFT / PENDING roles: only module keys left → DRAFT; keys usable again → PENDING; INACTIVE stays INACTIVE', async () => {
    const s = recalcSetup([
      role('PEND', {
        status: 'PENDING_CHANNEL_CONFIRMATION',
        confirmedChannel: null,
        calculatedChannel: 'MOBILE',
        permissionKeys: ['task.record.execute'],
      }),
      role('DRAFTISH', {
        status: 'DRAFT',
        confirmedChannel: null,
        calculatedChannel: 'NONE',
        permissionKeys: ['visit.record.create'],
      }),
      role('OFF', { status: 'INACTIVE', calculatedChannel: 'BOTH', permissionKeys: ['employee.record.view'] }),
    ]);
    await s.svc.recalculate(s.tx as never, 't', new Set(['visits']), 'x');
    const by = Object.fromEntries(s.updates.map((u) => [u.id, u.data]));
    expect(by.PEND).toMatchObject({ calculatedChannel: 'NONE', status: 'DRAFT' });
    expect(by.DRAFTISH).toMatchObject({ calculatedChannel: 'MOBILE', status: 'PENDING_CHANNEL_CONFIRMATION' });
    expect(by.OFF).toMatchObject({ calculatedChannel: 'WEB', status: 'INACTIVE' });
  });

  it('nothing changed → no write, no authz bump, no revocation', async () => {
    const s = recalcSetup([
      role('W', { calculatedChannel: 'WEB', confirmedChannel: 'WEB', permissionKeys: ['employee.record.view'] }),
    ]);
    expect(await s.svc.recalculate(s.tx as never, 't', new Set(), 'x')).toEqual({ roles: 0, revokedSessions: 0 });
    expect(s.tx.role.update).not.toHaveBeenCalled();
    expect(s.authz.bump).not.toHaveBeenCalled();
    expect(s.authz.revokeLostChannelSessions).not.toHaveBeenCalled();
  });
});

// ───────────────────────────── Gates, navigation, disclosure ─────────────────────────────

const gatesPrisma = (gates: { key: string; anyOf: string[] }[], surfaces: Record<string, unknown>[]) => {
  const g = vi.fn(() => Promise.resolve(gates));
  return {
    prisma: {
      client: { permissionGate: { findMany: g }, navigationSurface: { findMany: () => Promise.resolve(surfaces) } },
    } as unknown as PrismaService,
    g,
  };
};
const SURFACES = [
  { key: 'MOBILE_TAB', accessPermissionKey: 'portal.mobile.access', maxItems: 2, overflowSurface: 'MOBILE_DRAWER' },
  { key: 'MOBILE_DRAWER', accessPermissionKey: 'portal.mobile.access', maxItems: null, overflowSurface: null },
  { key: 'WEB_ORG', accessPermissionKey: 'portal.org.access', maxItems: null, overflowSurface: null },
];

describe('GatesService', () => {
  it('any-of sets from data; an unknown gate is an empty set (fail closed); cached until invalidated', async () => {
    const { prisma, g } = gatesPrisma(
      [{ key: 'mobile.visits', anyOf: ['visit.record.view', 'visit.record.create'] }],
      SURFACES,
    );
    const svc = new GatesService(prisma);
    expect(await svc.anyOf('mobile.visits')).toEqual(['visit.record.view', 'visit.record.create']);
    expect(await svc.anyOf('mobile.nope')).toEqual([]);
    expect(await svc.surface('MOBILE_TAB')).toMatchObject({ maxItems: 2 });
    expect(await svc.surface('NOPE')).toBeUndefined();
    expect(g).toHaveBeenCalledTimes(1);
    svc.invalidate();
    await svc.gates();
    expect(g).toHaveBeenCalledTimes(2);
  });
});

describe('NavigationService', () => {
  const rows = [
    {
      surface: 'MOBILE_TAB',
      key: 'home',
      parentKey: null,
      labels: { en: 'Home' },
      icon: null,
      route: 'home',
      order: 1,
      permissionKeys: [],
      moduleKey: null,
      gateKey: null,
    },
    {
      surface: 'MOBILE_TAB',
      key: 'today',
      parentKey: null,
      labels: {},
      icon: null,
      route: 'today',
      order: 2,
      permissionKeys: [],
      moduleKey: 'visits',
      gateKey: 'mobile.visits',
    },
    {
      surface: 'MOBILE_TAB',
      key: 'outlets',
      parentKey: null,
      labels: {},
      icon: null,
      route: 'outlets',
      order: 3,
      permissionKeys: [],
      moduleKey: 'customers',
      gateKey: 'mobile.customers',
    },
    {
      surface: 'MOBILE_DRAWER',
      key: 'profile',
      parentKey: null,
      labels: {},
      icon: null,
      route: 'profile',
      order: 1,
      permissionKeys: [],
      moduleKey: null,
      gateKey: null,
    },
    {
      surface: 'WEB_ORG',
      key: 'users',
      parentKey: null,
      labels: {},
      icon: null,
      route: '/users',
      order: 1,
      permissionKeys: ['employee.record.view'],
      moduleKey: null,
      gateKey: null,
    },
  ];
  const make = (modules: string[]) => {
    const { prisma: gp } = gatesPrisma(
      [
        { key: 'mobile.visits', anyOf: ['visit.record.view', 'visit.record.create'] },
        { key: 'mobile.customers', anyOf: ['customer.record.view', 'customer.field.create', 'visit.record.create'] },
      ],
      SURFACES,
    );
    const gates = new GatesService(gp);
    const prisma = {
      client: { navigationItem: { findMany: () => Promise.resolve(rows) } },
    } as unknown as PrismaService;
    return new NavigationService(
      prisma,
      { enabledModules: () => Promise.resolve(modules) } as unknown as EntitlementService,
      gates,
    );
  };
  const field = { permissions: new Set(['portal.mobile.access', 'visit.record.create']) };

  it('gate-bound items take the gate any-of set (single source with sync)', async () => {
    const nav = make(['visits', 'customers']);
    const tabs = await nav.surface('t', field, 'MOBILE_TAB');
    expect(tabs.map((i) => i.key)).toEqual(['home', 'today', 'outlets']);
    expect(tabs[1]!.permissionKeys).toEqual(['visit.record.view', 'visit.record.create']);
    const drawer = await nav.surface('t', field, 'MOBILE_DRAWER');
    expect(drawer.map((i) => i.key)).toEqual(['profile']);
  });
  it('no surface access key → []; unknown surface → []', async () => {
    const nav = make(['visits']);
    expect(await nav.surface('t', { permissions: new Set(['visit.record.create']) }, 'MOBILE_TAB')).toEqual([]);
    expect(await nav.surface('t', field, 'WEB_ORG')).toEqual([]);
    expect(await nav.surface('t', field, 'NOPE')).toEqual([]);
  });
  it('mobile(): tab cap from navigation_surfaces.max_items, overflow at the top of the drawer; modules filter', async () => {
    const nav = make(['visits', 'customers']);
    const m = await nav.mobile('t', field);
    expect(m.tabs.map((i) => i.key)).toEqual(['home', 'today']);
    expect(m.drawer.map((i) => i.key)).toEqual(['outlets', 'profile']);
    const off = await make([]).mobile('t', field);
    expect(off.tabs.map((i) => i.key)).toEqual(['home']);
  });
});

describe('DisclosureService', () => {
  const svc = (value: unknown) => {
    const find = vi.fn(() => Promise.resolve(value === undefined ? null : { value }));
    return {
      s: new DisclosureService({ client: { platformSetting: { findUnique: find } } } as unknown as PrismaService),
      find,
    };
  };
  it('no current version: any acceptance counts; never accepted → false', async () => {
    const { s } = svc(undefined);
    expect(await s.accepted({ locationDisclosureAcceptedAt: new Date(), locationDisclosureVersion: 'old' })).toBe(true);
    expect(await s.accepted({ locationDisclosureAcceptedAt: null, locationDisclosureVersion: null })).toBe(false);
  });
  it('a current version forces re-acceptance of another text version; blank / non-string settings mean none', async () => {
    const { s } = svc(' v2 ');
    expect(await s.currentVersion()).toBe('v2');
    expect(await s.accepted({ locationDisclosureAcceptedAt: new Date(), locationDisclosureVersion: 'v1' })).toBe(false);
    expect(await s.accepted({ locationDisclosureAcceptedAt: new Date(), locationDisclosureVersion: 'v2' })).toBe(true);
    expect(await svc('  ').s.currentVersion()).toBeNull();
    expect(await svc(7).s.currentVersion()).toBeNull();
  });
  it('cached until invalidated', async () => {
    const { s, find } = svc('v1');
    await s.currentVersion();
    await s.currentVersion();
    expect(find).toHaveBeenCalledTimes(1);
    s.invalidate();
    await s.currentVersion();
    expect(find).toHaveBeenCalledTimes(2);
  });
});

// ───────────────────────────── Scope service (§5) ─────────────────────────────

describe('ScopeService', () => {
  const scope = new ScopeService();
  const sqlText = (s: { strings?: readonly string[]; sql?: string }) => (s as { sql: string }).sql;

  it('visible(auth, permission): the scope of THAT permission (CR-006), OWN when unknown (safe default)', () => {
    const auth = { userId: 'a' };
    expect(scope.visible(auth, 'employee.record.view')).toEqual({ scope: 'OWN', actorId: 'a', maxDepth: null });
    const scopes = new Map([
      ['report.export.run', { scope: 'ORG' as const, maxDepth: null }],
      ['employee.record.view', { scope: 'REPORTING_SUBTREE' as const, maxDepth: null }],
      ['visit.record.view', { scope: 'REPORTING_SUBTREE' as const, maxDepth: 1 }],
    ]);
    const run = <T>(fn: () => T) => RequestContext.run({ dataScope: 'ORG', scopes } as never, fn);
    // the broadest scope of the user (ORG, from the reporting role) never leaks into employee.record.view
    expect(run(() => scope.visible(auth, 'employee.record.view').scope)).toBe('REPORTING_SUBTREE');
    expect(run(() => scope.visible(auth, 'report.export.run').scope)).toBe('ORG');
    // all-of → narrowest; any-of → broadest held; a key not held → OWN
    expect(run(() => scope.visible(auth, ['employee.record.view', 'report.export.run']).scope)).toBe(
      'REPORTING_SUBTREE',
    );
    expect(run(() => scope.visible(auth, ['visit.record.view', 'employee.record.view'], 'any'))).toMatchObject({
      scope: 'REPORTING_SUBTREE',
      maxDepth: null,
    });
    expect(run(() => scope.visible(auth, ['visit.record.view', 'employee.record.view']))).toMatchObject({
      maxDepth: 1,
    });
    expect(run(() => scope.visible(auth, 'role.record.manage').scope)).toBe('OWN');
  });
  it('sql(): a depth-limited subtree stops the recursion at max depth (CR-002)', () => {
    const col = { sql: 'u.id', strings: ['u.id'], values: [] } as never;
    const sql = sqlText(scope.sql({ scope: 'REPORTING_SUBTREE', actorId: 'a', maxDepth: 1 }, col));
    expect(sql).toContain('depth');
  });
  it('sql(): ORG → TRUE, OWN → equality, subtree scopes → recursive CTE subquery (no id list)', () => {
    const col = { sql: 'u.id', strings: ['u.id'], values: [] } as never;
    expect(sqlText(scope.sql({ scope: 'ORG', actorId: 'a' }, col))).toBe('TRUE');
    expect(sqlText(scope.sql({ scope: 'OWN', actorId: 'a' }, col))).toContain('= ');
    for (const s of ['REPORTING_SUBTREE', 'TERRITORY_SUBTREE'] as const) {
      expect(sqlText(scope.sql({ scope: s, actorId: 'a' }, col))).toContain('WITH RECURSIVE');
    }
  });
  it('isVisible: ORG / OWN answer without a query; subtree runs one EXISTS', async () => {
    const q = vi.fn(() => Promise.resolve([{ ok: true }]));
    const tx = { $queryRaw: q } as never;
    expect(await scope.isVisible(tx, { scope: 'ORG', actorId: 'a' }, 'z')).toBe(true);
    expect(await scope.isVisible(tx, { scope: 'OWN', actorId: 'a' }, 'a')).toBe(true);
    expect(await scope.isVisible(tx, { scope: 'OWN', actorId: 'a' }, 'z')).toBe(false);
    expect(q).not.toHaveBeenCalled();
    expect(await scope.isVisible(tx, { scope: 'REPORTING_SUBTREE', actorId: 'a' }, 'z')).toBe(true);
    expect(q).toHaveBeenCalledTimes(1);
  });
  it('assertVisible: out of scope → 404 NOT_FOUND (never 403, no existence leak)', async () => {
    const tx = { $queryRaw: () => Promise.resolve([{ ok: false }]) } as never;
    await expect(scope.assertVisible(tx, { scope: 'REPORTING_SUBTREE', actorId: 'a' }, 'z')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  it('cursorBinding: ORG / OWN are stable; subtree scopes include the actor scope_version', async () => {
    const tx = { user: { findUnique: () => Promise.resolve({ scopeVersion: 7 }) } } as never;
    expect(await scope.cursorBinding(tx, { scope: 'ORG', actorId: 'a' })).toBe('ORG');
    expect(await scope.cursorBinding(tx, { scope: 'OWN', actorId: 'a' })).toBe('OWN');
    expect(await scope.cursorBinding(tx, { scope: 'REPORTING_SUBTREE', actorId: 'a' })).toBe('REPORTING_SUBTREE:7');
  });
  it('subtreeMoved: no scoped records in the moved subtree → nobody bumped; records → managers above both bumped', async () => {
    const exec = vi.fn(() => Promise.resolve(3));
    const none = { $queryRaw: () => Promise.resolve([{ ok: false }]), $executeRaw: exec } as never;
    expect(await scope.subtreeMoved(none, 'u', 'm1', 'm2')).toBe(0);
    expect(exec).not.toHaveBeenCalled();
    const some = { $queryRaw: () => Promise.resolve([{ ok: true }]), $executeRaw: exec } as never;
    expect(await scope.subtreeMoved(some, 'u', null, null)).toBe(0);
    expect(await scope.subtreeMoved(some, 'u', 'm1', null)).toBe(3);
    expect(exec).toHaveBeenCalledTimes(1);
  });
  it('wouldCycle: self short-circuits; otherwise the upward walk decides', async () => {
    const q = vi.fn(() => Promise.resolve([{ cycle: true }]));
    expect(await scope.wouldCycle({ $queryRaw: q } as never, 'u', 'u')).toBe(true);
    expect(q).not.toHaveBeenCalled();
    expect(await scope.wouldCycle({ $queryRaw: q } as never, 'u', 'm')).toBe(true);
    expect(await scope.wouldCycle({ $queryRaw: () => Promise.resolve([]) } as never, 'u', 'm')).toBe(false);
  });
});
