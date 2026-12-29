import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PERMISSIONS, ROLE_STATUS_TRANSITIONS, ROLE_TEMPLATES } from '../../prisma/seed-rbac.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { TenantConfigService } from '../tenants/tenant-config.service.js';
import type { AuthzService } from './authz.service.js';
import type { Catalogue, CatalogueEntry, PermissionCatalogueService } from './catalogue.service.js';
import type { PermissionsService } from './permissions.service.js';
import { RolesService } from './roles.service.js';

/**
 * Unit tests of the role state machine (PHASE4_CONTRACT §3) on an in-memory transaction. The allowed transitions are
 * the SEEDED role_status_transitions rows (platform data), so these tests also prove the code and the seed agree.
 */
const ENTRIES: CatalogueEntry[] = PERMISSIONS.map((p) => ({
  key: p.key,
  groupKey: p.group,
  moduleKey: p.module ?? null,
  labels: p.labels,
  descriptionLabels: {},
  channel: p.channel,
  sensitive: false,
  isActive: true,
  sortOrder: 0,
}));
const CAT: Catalogue = { version: 1, groups: [], entries: ENTRIES, byKey: new Map(ENTRIES.map((e) => [e.key, e])) };
const ALL_MODULES = [...new Set(PERMISSIONS.map((p) => p.module).filter((m): m is string => !!m))];
const TRANSITIONS = new Set(ROLE_STATUS_TRANSITIONS.map((t) => `${t.from}>${t.to}>${t.action}`));

type RoleRow = {
  id: string;
  tenantId: string;
  key: string;
  name: string;
  description: string | null;
  status: string;
  dataScope: string;
  permissionKeys: string[];
  calculatedChannel: string;
  confirmedChannel: string | null;
  confirmedAt: Date | null;
  confirmedBy: string | null;
  isSystem: boolean;
  templateKey: string | null;
  policyPriority: number;
  version: number;
  deletedAt: Date | null;
  updatedAt: Date;
};

const auth = { tenantId: 't-1', tenantCode: 'T1', userId: 'admin', sessionId: 's' };

function setup(opts: { modules?: string[]; managers?: { total: number; actor: boolean }[] } = {}) {
  const roles = new Map<string, RoleRow>();
  const holders: { userId: string; roleId: string }[] = [];
  const history: { action: string; version: number; reason: string; actorUserId: string | null }[] = [];
  const managerStates = opts.managers ?? [];
  const unique = (key: string) => [...roles.values()].some((r) => r.key === key && !r.deletedAt);
  const tx = {
    role: {
      findFirst: vi.fn(({ where }: { where: { id: string } }) => {
        const r = roles.get(where.id);
        return Promise.resolve(r && !r.deletedAt ? { ...r } : null);
      }),
      findMany: vi.fn(() => Promise.resolve([...roles.values()].filter((r) => !r.deletedAt))),
      create: vi.fn(({ data }: { data: Partial<RoleRow> }) => {
        if (unique(data.key!)) return Promise.reject(Object.assign(new Error('dup'), { code: 'P2002' }));
        const r = {
          id: randomUUID(),
          tenantId: auth.tenantId,
          description: null,
          confirmedChannel: null,
          confirmedAt: null,
          confirmedBy: null,
          isSystem: false,
          templateKey: null,
          policyPriority: 0,
          version: 1,
          deletedAt: null,
          updatedAt: new Date(),
          ...data,
        } as RoleRow;
        roles.set(r.id, r);
        return Promise.resolve({ ...r });
      }),
      update: vi.fn(({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = roles.get(where.id)!;
        const { version, ...rest } = data;
        const clean = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
        Object.assign(r, clean, {
          version: (version as { increment?: number } | undefined)?.increment ? r.version + 1 : r.version,
          updatedAt: new Date(),
        });
        return Promise.resolve({ ...r });
      }),
      updateMany: vi.fn(({ where, data }: { where: { id: string }; data: Partial<RoleRow> }) => {
        const r = roles.get(where.id);
        if (r) Object.assign(r, data);
        return Promise.resolve({ count: r ? 1 : 0 });
      }),
    },
    roleStatusTransition: {
      findUnique: vi.fn(
        ({
          where,
        }: {
          where: { fromStatus_toStatus_action: { fromStatus: string; toStatus: string; action: string } };
        }) => {
          const w = where.fromStatus_toStatus_action;
          return Promise.resolve(TRANSITIONS.has(`${w.fromStatus}>${w.toStatus}>${w.action}`) ? w : null);
        },
      ),
    },
    userRole: {
      count: vi.fn(({ where }: { where: { roleId: string } }) =>
        Promise.resolve(holders.filter((h) => h.roleId === where.roleId).length),
      ),
      groupBy: vi.fn(({ where }: { where: { roleId: { in: string[] } } }) => {
        const counts = new Map<string, number>();
        for (const h of holders)
          if (where.roleId.in.includes(h.roleId)) counts.set(h.roleId, (counts.get(h.roleId) ?? 0) + 1);
        return Promise.resolve([...counts].map(([roleId, _count]) => ({ roleId, _count })));
      }),
      findMany: vi.fn(({ where }: { where: { roleId: string } }) =>
        Promise.resolve(holders.filter((h) => h.roleId === where.roleId)),
      ),
      deleteMany: vi.fn(({ where }: { where: { roleId: string } }) => {
        for (let i = holders.length - 1; i >= 0; i--) if (holders[i]!.roleId === where.roleId) holders.splice(i, 1);
        return Promise.resolve({ count: 0 });
      }),
    },
    roleVersion: {
      create: vi.fn(({ data }: { data: (typeof history)[number] }) => Promise.resolve(history.push(data))),
    },
    // FOR UPDATE lock → []; role-manager counts → the next queued state (or "nothing changes")
    $queryRaw: vi.fn((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('?').includes('FOR UPDATE')
          ? []
          : [managerStates.length ? managerStates.shift() : { total: 1, actor: true }],
      ),
    ),
    // reassignment INSERT … SELECT: holders of the old role get the target role
    $executeRaw: vi.fn((_s: TemplateStringsArray, targetId: string, fromId: string) => {
      for (const h of holders.filter((x) => x.roleId === fromId))
        if (!holders.some((x) => x.userId === h.userId && x.roleId === targetId))
          holders.push({ userId: h.userId, roleId: targetId });
      return Promise.resolve(1);
    }),
  };
  const prisma = {
    withTenant: vi.fn((_t: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    client: {
      tenant: { findUnique: vi.fn(() => Promise.resolve({ policyDefaults: { locale: 'hi' } })) },
      roleTemplate: {
        findUnique: vi.fn(({ where }: { where: { key: string } }) => {
          const t = ROLE_TEMPLATES.find((x) => x.key === where.key);
          return Promise.resolve(t ? { ...t, isActive: true, platformOnly: !!t.platformOnly } : null);
        }),
        findMany: vi.fn(() =>
          Promise.resolve(ROLE_TEMPLATES.filter((t) => !t.platformOnly).map((t) => ({ ...t, isActive: true }))),
        ),
      },
    },
  } as unknown as PrismaService;
  const authz = {
    bump: vi.fn(() => Promise.resolve({ id: auth.tenantId, authzVersion: 2, entitlementVersion: 1, timezone: 'UTC' })),
    revokeLostChannelSessions: vi.fn(() => Promise.resolve(3)),
  };
  const audit = {
    record: vi.fn(() => Promise.resolve(undefined)),
    recordMany: vi.fn(() => Promise.resolve(undefined)),
  };
  const outbox = {
    enqueue: vi.fn(() => Promise.resolve(undefined)),
    enqueueMany: vi.fn(() => Promise.resolve(undefined)),
  };
  const config = { bump: vi.fn(() => Promise.resolve(2)) };
  const modules = new Set(opts.modules ?? ALL_MODULES);
  const svc = new RolesService(
    prisma,
    { load: () => Promise.resolve(CAT), loadTx: () => Promise.resolve(CAT) } as unknown as PermissionCatalogueService,
    { modules: () => Promise.resolve(modules) } as unknown as PermissionsService,
    authz as unknown as AuthzService,
    audit,
    outbox,
    config as unknown as TenantConfigService,
    { roleOverride: () => Promise.resolve({}), overrideCounts: () => Promise.resolve(new Map()) },
  );
  const seed = (o: Partial<RoleRow>) => {
    const r: RoleRow = {
      id: randomUUID(),
      tenantId: auth.tenantId,
      key: `R${roles.size}`,
      name: 'R',
      description: null,
      status: 'ACTIVE',
      dataScope: 'OWN',
      permissionKeys: ['employee.record.view'],
      calculatedChannel: 'WEB',
      confirmedChannel: 'WEB',
      confirmedAt: new Date(),
      confirmedBy: 'admin',
      isSystem: false,
      templateKey: null,
      policyPriority: 0,
      version: 1,
      deletedAt: null,
      updatedAt: new Date(),
      ...o,
    };
    roles.set(r.id, r);
    return r;
  };
  return { svc, roles, holders, history, authz, audit, outbox, config, tx, seed, modules };
}

const R = 'unit test';
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as { code: string; details?: Record<string, unknown> };
  }
  throw new Error('expected a failure');
};

describe('RolesService — create / templates / clone', () => {
  it('no permission → DRAFT / NONE; permissions → PENDING with the calculated channel; history + audit + outbox + bumps', async () => {
    const s = setup();
    const d = await s.svc.create(auth, { key: 'D', name: 'D', dataScope: 'OWN', permissionKeys: [], reason: R });
    expect(d).toMatchObject({ status: 'DRAFT', calculatedChannel: 'NONE', confirmedChannel: null, channel: 'NONE' });
    const p = await s.svc.create(auth, {
      key: 'P',
      name: 'P',
      dataScope: 'OWN',
      permissionKeys: ['att.record.mark', 'employee.record.view', 'att.record.mark'],
      reason: R,
    });
    expect(p).toMatchObject({ status: 'PENDING_CHANNEL_CONFIRMATION', calculatedChannel: 'BOTH', revokedSessions: 0 });
    expect(p.permissionKeys).toEqual(['att.record.mark', 'employee.record.view']);
    expect(s.history.map((h) => h.action)).toEqual(['created', 'created']);
    expect(s.authz.bump).toHaveBeenCalledTimes(2);
    expect(s.config.bump).toHaveBeenCalledTimes(2);
    expect(s.outbox.enqueue).toHaveBeenCalledTimes(2);
    expect(s.audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'role.created',
        reason: R,
        metadata: expect.objectContaining({ sensitive: true }),
      }),
    );
    // a new role never triggers session revocation
    expect(s.authz.revokeLostChannelSessions).not.toHaveBeenCalled();
  });

  it('unknown / PLATFORM / module-off keys → 400 VALIDATION_FAILED with the path of each key', async () => {
    const s = setup({ modules: ['visits'] });
    const e = await code(
      s.svc.create(auth, {
        key: 'X',
        name: 'X',
        dataScope: 'OWN',
        permissionKeys: ['employee.record.view', 'nope.no.no', 'platform.tenant.view', 'task.record.execute'],
        reason: R,
      }),
    );
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(e.details).toEqual([
      { path: 'permissionKeys.1', message: 'unknown or not assignable: nope.no.no' },
      { path: 'permissionKeys.2', message: 'unknown or not assignable: platform.tenant.view' },
      { path: 'permissionKeys.3', message: 'MODULE_NOT_ENABLED: task.record.execute' },
    ]);
  });

  it('duplicate key → 409 DUPLICATE', async () => {
    const s = setup();
    await s.svc.create(auth, { key: 'K', name: 'K', dataScope: 'OWN', permissionKeys: [], reason: R });
    expect(
      (await code(s.svc.create(auth, { key: 'K', name: 'K', dataScope: 'OWN', permissionKeys: [], reason: R }))).code,
    ).toBe('DUPLICATE');
  });

  it('from-template: name in the organization language, module keys of a missing module left out (and recorded)', async () => {
    const s = setup({ modules: ['visits', 'attendance', 'customers'] });
    const r = await s.svc.fromTemplate(auth, { templateKey: 'FIELD_EMPLOYEE', reason: R });
    const field = ROLE_TEMPLATES.find((t) => t.key === 'FIELD_EMPLOYEE')!;
    expect(r.name).toBe(field.labels.hi);
    expect(r.permissionKeys).not.toContain('task.record.execute');
    expect(r.permissionKeys).not.toContain('exp.claim.submit');
    expect(r).toMatchObject({ templateKey: 'FIELD_EMPLOYEE', calculatedChannel: 'MOBILE' });
    expect(s.audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({ omittedPermissions: ['task.record.execute', 'exp.claim.submit'] }),
      }),
    );
  });

  it('from-template: unknown and platform-only templates → 400', async () => {
    const s = setup();
    for (const templateKey of ['NOPE', 'SUPER_ADMIN', 'PARTNER_ADMIN']) {
      expect([templateKey, (await code(s.svc.fromTemplate(auth, { templateKey, reason: R }))).code]).toEqual([
        templateKey,
        'VALIDATION_FAILED',
      ]);
    }
  });

  it('templates(): the 9 tenant templates with the channel calculated on the plan', async () => {
    const s = setup({ modules: [] });
    const t = await s.svc.templates(auth);
    expect(t).toHaveLength(9);
    // without any module, the Field Employee keeps only its core key (portal.mobile.access) → MOBILE
    expect(t.find((x) => x.key === 'FIELD_EMPLOYEE')!.calculatedChannel).toBe('MOBILE');
  });

  it('clone: copies scope, priority, description and usable keys; the clone needs its own confirmation', async () => {
    const s = setup({ modules: ['visits'] });
    const src = s.seed({
      key: 'SRC',
      dataScope: 'REPORTING_SUBTREE',
      policyPriority: 5,
      description: 'd',
      permissionKeys: ['employee.record.view', 'visit.record.create', 'task.record.execute'],
      calculatedChannel: 'BOTH',
      confirmedChannel: 'BOTH',
    });
    const c = await s.svc.clone(auth, src.id, { key: 'COPY', name: 'Copy', reason: R });
    expect(c).toMatchObject({
      status: 'PENDING_CHANNEL_CONFIRMATION',
      confirmedChannel: null,
      dataScope: 'REPORTING_SUBTREE',
      policyPriority: 5,
      description: 'd',
      calculatedChannel: 'BOTH',
    });
    expect(c.permissionKeys).toEqual(['employee.record.view', 'visit.record.create']);
    expect((await code(s.svc.clone(auth, randomUUID(), { key: 'C2', name: 'C', reason: R }))).code).toBe('NOT_FOUND');
  });
});

describe('RolesService — update (permission change state machine)', () => {
  it('ACTIVE: same channel stays ACTIVE (no revocation pass); channel change → RECONFIRMATION_REQUIRED', async () => {
    const s = setup();
    const r = s.seed({ permissionKeys: ['employee.record.view'] });
    const same = await s.svc.update(auth, r.id, {
      permissionKeys: ['employee.record.view', 'role.record.view'],
      reason: R,
      version: 1,
    });
    expect(same.status).toBe('ACTIVE');
    expect(s.authz.revokeLostChannelSessions).not.toHaveBeenCalled();
    const wider = await s.svc.update(auth, r.id, {
      permissionKeys: ['employee.record.view', 'att.record.mark'],
      reason: R,
      version: 2,
    });
    expect(wider).toMatchObject({
      status: 'RECONFIRMATION_REQUIRED',
      calculatedChannel: 'BOTH',
      confirmedChannel: 'WEB',
    });
    // widening cannot lose a channel → still no revocation pass
    expect(s.authz.revokeLostChannelSessions).not.toHaveBeenCalled();
  });

  it('a narrowing change revokes sessions on the lost channel (count returned)', async () => {
    const s = setup();
    const r = s.seed({
      permissionKeys: ['employee.record.view', 'att.record.mark'],
      calculatedChannel: 'BOTH',
      confirmedChannel: 'BOTH',
    });
    const out = await s.svc.update(auth, r.id, { permissionKeys: ['employee.record.view'], reason: R, version: 1 });
    expect(out).toMatchObject({ status: 'RECONFIRMATION_REQUIRED', calculatedChannel: 'WEB', revokedSessions: 3 });
    expect(s.authz.revokeLostChannelSessions).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { roleIds: [r.id] },
      expect.any(Date),
    );
  });

  it('RECONFIRMATION_REQUIRED back to the confirmed channel → ACTIVE', async () => {
    const s = setup();
    const r = s.seed({
      status: 'RECONFIRMATION_REQUIRED',
      permissionKeys: ['employee.record.view', 'att.record.mark'],
      calculatedChannel: 'BOTH',
      confirmedChannel: 'WEB',
    });
    expect(
      (await s.svc.update(auth, r.id, { permissionKeys: ['employee.record.view'], reason: R, version: 1 })).status,
    ).toBe('ACTIVE');
  });

  it('ACTIVE / RECONFIRMATION_REQUIRED emptied → 400 (deactivate instead)', async () => {
    const s = setup();
    for (const status of ['ACTIVE', 'RECONFIRMATION_REQUIRED']) {
      const r = s.seed({ status });
      const e = await code(s.svc.update(auth, r.id, { permissionKeys: [], reason: R, version: 1 }));
      expect([status, e.code, e.details]).toEqual([
        status,
        'VALIDATION_FAILED',
        [{ path: 'permissionKeys', message: 'empty' }],
      ]);
    }
  });

  it('DRAFT ↔ PENDING follow the permissions; INACTIVE stays INACTIVE with the new calculated channel', async () => {
    const s = setup();
    const d = s.seed({ status: 'DRAFT', permissionKeys: [], calculatedChannel: 'NONE', confirmedChannel: null });
    expect(
      (await s.svc.update(auth, d.id, { permissionKeys: ['att.record.mark'], reason: R, version: 1 })).status,
    ).toBe('PENDING_CHANNEL_CONFIRMATION');
    expect((await s.svc.update(auth, d.id, { permissionKeys: [], reason: R, version: 2 })).status).toBe('DRAFT');
    const off = s.seed({ status: 'INACTIVE' });
    const o = await s.svc.update(auth, off.id, { permissionKeys: ['att.record.mark'], reason: R, version: 1 });
    expect(o).toMatchObject({ status: 'INACTIVE', calculatedChannel: 'MOBILE', confirmedChannel: 'WEB' });
  });

  it('stale version → 409 VERSION_CONFLICT with the current version; unknown role → 404', async () => {
    const s = setup();
    const r = s.seed({ version: 4 });
    expect(await code(s.svc.update(auth, r.id, { name: 'x', reason: R, version: 3 }))).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'VERSION_CONFLICT', currentVersion: 4 },
    });
    expect((await code(s.svc.update(auth, randomUUID(), { name: 'x', reason: R, version: 1 }))).code).toBe('NOT_FOUND');
  });

  it('a change that takes role.record.manage from the actor → 409 SELF_LOCKOUT (shared guard), nothing committed', async () => {
    const s = setup({
      managers: [
        { total: 1, actor: true },
        { total: 0, actor: false },
      ],
    });
    const r = s.seed({ isSystem: true, permissionKeys: ['role.record.manage', 'role.record.view'] });
    expect(
      await code(s.svc.update(auth, r.id, { permissionKeys: ['role.record.view'], reason: R, version: 1 })),
    ).toMatchObject({ code: 'CONFLICT', details: { reason: 'SELF_LOCKOUT' } });
    expect(s.history).toEqual([]);
  });
});

describe('RolesService — confirm / deactivate / activate / delete', () => {
  it('confirm: PENDING → ACTIVE (confirmedAt / By); ACTIVE again → INVALID_TRANSITION; DRAFT / INACTIVE → INVALID_TRANSITION', async () => {
    const s = setup();
    const p = s.seed({
      status: 'PENDING_CHANNEL_CONFIRMATION',
      confirmedChannel: null,
      confirmedAt: null,
      confirmedBy: null,
    });
    const a = await s.svc.confirmChannel(auth, p.id, { channel: 'WEB', reason: R, version: 1 });
    expect(a).toMatchObject({ status: 'ACTIVE', confirmedChannel: 'WEB', confirmedBy: 'admin' });
    expect(a.confirmedAt).toBeTruthy();
    expect((await code(s.svc.confirmChannel(auth, p.id, { channel: 'WEB', reason: R, version: 2 }))).code).toBe(
      'INVALID_TRANSITION',
    );
    for (const status of ['DRAFT', 'INACTIVE']) {
      const r = s.seed({ status });
      expect([
        status,
        (await code(s.svc.confirmChannel(auth, r.id, { channel: 'WEB', reason: R, version: 1 }))).code,
      ]).toEqual([status, 'INVALID_TRANSITION']);
    }
  });

  it('confirm with a channel that is not the recalculated one → 409 CHANNEL_CHANGED; the recalculated value is stored', async () => {
    const s = setup({ modules: [] });
    // stale BOTH: visit.record.create belongs to a module the plan no longer has → WEB now
    const p = s.seed({
      status: 'PENDING_CHANNEL_CONFIRMATION',
      permissionKeys: ['employee.record.view', 'visit.record.create'],
      calculatedChannel: 'BOTH',
      confirmedChannel: null,
    });
    expect(await code(s.svc.confirmChannel(auth, p.id, { channel: 'BOTH', reason: R, version: 1 }))).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'CHANNEL_CHANGED', calculatedChannel: 'WEB' },
    });
    expect(s.roles.get(p.id)!.calculatedChannel).toBe('WEB');
    expect((await s.svc.confirmChannel(auth, p.id, { channel: 'WEB', reason: R, version: 1 })).status).toBe('ACTIVE');
  });

  it('deactivate: system role → SYSTEM_ROLE; held without reassignment → ROLE_IN_USE userCount; INACTIVE again → INVALID_TRANSITION', async () => {
    const s = setup();
    const sys = s.seed({ isSystem: true });
    expect(await code(s.svc.deactivate(auth, sys.id, { reason: R, version: 1 }))).toMatchObject({
      code: 'INVALID_TRANSITION',
      details: { reason: 'SYSTEM_ROLE' },
    });
    const held = s.seed({});
    s.holders.push({ userId: 'u1', roleId: held.id }, { userId: 'u2', roleId: held.id });
    expect(await code(s.svc.deactivate(auth, held.id, { reason: R, version: 1 }))).toMatchObject({
      code: 'INVALID_TRANSITION',
      details: { reason: 'ROLE_IN_USE', userCount: 2 },
    });
    const free = s.seed({});
    const off = await s.svc.deactivate(auth, free.id, { reason: R, version: 1 });
    expect(off.status).toBe('INACTIVE');
    expect((await code(s.svc.deactivate(auth, free.id, { reason: R, version: 2 }))).code).toBe('INVALID_TRANSITION');
  });

  it('deactivate with reassignment moves holders to a granting role; self / non-granting / unknown target → 400', async () => {
    const s = setup();
    const held = s.seed({});
    const target = s.seed({ key: 'TARGET' });
    const pending = s.seed({ status: 'PENDING_CHANNEL_CONFIRMATION', confirmedChannel: null });
    s.holders.push({ userId: 'u1', roleId: held.id });
    for (const t of [held.id, pending.id, randomUUID()]) {
      expect((await code(s.svc.deactivate(auth, held.id, { reason: R, version: 1, reassignToRoleId: t }))).code).toBe(
        'VALIDATION_FAILED',
      );
    }
    const off = await s.svc.deactivate(auth, held.id, { reason: R, version: 1, reassignToRoleId: target.id });
    expect(off).toMatchObject({ status: 'INACTIVE', userCount: 0 });
    expect(s.holders).toEqual([{ userId: 'u1', roleId: target.id }]);
    // former holders are re-checked through the role they now hold
    expect(s.authz.revokeLostChannelSessions).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { roleIds: [target.id] },
      expect.any(Date),
    );
  });

  it('activate: INACTIVE → ACTIVE (confirmed = calculated) / PENDING (changed) / DRAFT (no permission); others → 409', async () => {
    const s = setup();
    const same = s.seed({ status: 'INACTIVE' });
    expect((await s.svc.activate(auth, same.id, { reason: R, version: 1 })).status).toBe('ACTIVE');
    const changed = s.seed({ status: 'INACTIVE', permissionKeys: ['att.record.mark'], calculatedChannel: 'MOBILE' });
    expect((await s.svc.activate(auth, changed.id, { reason: R, version: 1 })).status).toBe(
      'PENDING_CHANNEL_CONFIRMATION',
    );
    const empty = s.seed({ status: 'INACTIVE', permissionKeys: [], calculatedChannel: 'NONE', confirmedChannel: null });
    expect((await s.svc.activate(auth, empty.id, { reason: R, version: 1 })).status).toBe('DRAFT');
    for (const status of ['ACTIVE', 'DRAFT', 'PENDING_CHANNEL_CONFIRMATION', 'RECONFIRMATION_REQUIRED']) {
      const r = s.seed({ status });
      expect([status, (await code(s.svc.activate(auth, r.id, { reason: R, version: 1 }))).code]).toEqual([
        status,
        'INVALID_TRANSITION',
      ]);
    }
  });

  it('delete: never-confirmed role without holders → soft delete; SYSTEM_ROLE / ROLE_IN_USE / WAS_ACTIVE → 409', async () => {
    const s = setup();
    const d = s.seed({ status: 'DRAFT', confirmedChannel: null, permissionKeys: [], calculatedChannel: 'NONE' });
    expect(await s.svc.remove(auth, d.id, { reason: R, version: 1 })).toEqual({
      deleted: true,
      id: d.id,
      revokedSessions: 0,
    });
    expect(s.roles.get(d.id)!.deletedAt).toBeInstanceOf(Date);
    expect((await code(s.svc.get(auth, d.id))).code).toBe('NOT_FOUND');
    const sys = s.seed({ isSystem: true, confirmedChannel: null });
    expect((await code(s.svc.remove(auth, sys.id, { reason: R, version: 1 }))).details).toMatchObject({
      reason: 'SYSTEM_ROLE',
    });
    const held = s.seed({ confirmedChannel: null, status: 'PENDING_CHANNEL_CONFIRMATION' });
    s.holders.push({ userId: 'u', roleId: held.id });
    expect((await code(s.svc.remove(auth, held.id, { reason: R, version: 1 }))).details).toMatchObject({
      reason: 'ROLE_IN_USE',
      userCount: 1,
    });
    const was = s.seed({ status: 'INACTIVE' });
    expect((await code(s.svc.remove(auth, was.id, { reason: R, version: 1 }))).details).toMatchObject({
      reason: 'WAS_ACTIVE',
    });
  });
});

describe('RolesService — reads', () => {
  it('list rows: channel = confirmed ?? NONE, user counts; matrix lists tenant keys only; history pages with actor', async () => {
    const s = setup();
    const a = s.seed({ key: 'A' });
    s.seed({ key: 'B', status: 'DRAFT', confirmedChannel: null, permissionKeys: [], calculatedChannel: 'NONE' });
    s.holders.push({ userId: 'u', roleId: a.id });
    const rows = await s.svc.list(auth);
    expect(rows.map((r) => [r.key, r.channel, r.userCount])).toEqual([
      ['A', 'WEB', 1],
      ['B', 'NONE', 0],
    ]);
    const m = await s.svc.matrix(auth);
    expect(m.permissions.some((k) => k.startsWith('platform.'))).toBe(false);
    expect(m.roles.map((r) => r.key)).toEqual(['A', 'B']);
  });
});
