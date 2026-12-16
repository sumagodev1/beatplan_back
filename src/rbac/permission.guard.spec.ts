import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import type { PermissionCatalogueService } from './catalogue.service.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from './decorators.js';
import { AppError } from '../common/errors/app-error.js';
import type { EntitlementService } from '../saas/entitlement.service.js';
import { PermissionGuard } from './permission.guard.js';

@RequireAnyPermission('portal.mobile.access')
class Mobile {
  @RequireAnyPermission('a.b.c', 'd.e.f')
  both() {}
  plain() {}
}
class Bare {
  nothing() {}
  @AuthenticatedOnly()
  open() {}
  @RequirePermissions('a.b.c')
  one() {}
}

const catalogue = {
  load: () =>
    Promise.resolve({
      byKey: new Map(['portal.mobile.access', 'a.b.c', 'd.e.f'].map((k) => [k, { key: k, channel: 'BOTH' }] as const)),
    }),
} as unknown as PermissionCatalogueService;

const run = (cls: object, method: string, permissions: string[]) => {
  const ctx = {
    getHandler: () => (cls as { prototype: Record<string, unknown> }).prototype[method],
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => ({ beatplan: { authz: { permissions: new Set(permissions) } } }) }),
  } as unknown as ExecutionContext;
  return new PermissionGuard(new Reflector(), catalogue).canActivate(ctx);
};

describe('PermissionGuard (review M6 default-deny, M7 class + method any-of groups AND-ed)', () => {
  it('a route that declares nothing is refused with NO_PERMISSION_DECLARED', async () => {
    await expect(run(Bare, 'nothing', ['a.b.c'])).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'NO_PERMISSION_DECLARED' },
    });
  });
  it('@AuthenticatedOnly() lets every signed-in user through', async () => {
    await expect(run(Bare, 'open', [])).resolves.toBe(true);
  });
  it('all-of keys: missing → FORBIDDEN details.permission', async () => {
    await expect(run(Bare, 'one', [])).rejects.toMatchObject({ code: 'FORBIDDEN', details: { permission: 'a.b.c' } });
    await expect(run(Bare, 'one', ['a.b.c'])).resolves.toBe(true);
  });
  it('class and method any-of groups must BOTH be met (the method no longer replaces the class)', async () => {
    await expect(run(Mobile, 'both', ['a.b.c'])).rejects.toMatchObject({
      details: { permission: 'portal.mobile.access' },
    });
    await expect(run(Mobile, 'both', ['portal.mobile.access'])).rejects.toMatchObject({
      details: { anyOf: ['a.b.c', 'd.e.f'] },
    });
    await expect(run(Mobile, 'both', ['portal.mobile.access', 'd.e.f'])).resolves.toBe(true);
    await expect(run(Mobile, 'plain', ['portal.mobile.access'])).resolves.toBe(true);
  });
});

describe('PermissionGuard — module-tied permissions answer the entitlement error first (§11.10.4)', () => {
  class Mod {
    @RequirePermissions('approval.delegate')
    tied() {}
    @RequirePermissions('core.thing')
    core() {}
    @RequireAnyPermission('approval.delegate', 'core.thing')
    mixed() {}
  }
  const cat = {
    load: () =>
      Promise.resolve({
        byKey: new Map([
          ['approval.delegate', { key: 'approval.delegate', channel: 'BOTH', moduleKey: 'approvals' }],
          ['core.thing', { key: 'core.thing', channel: 'BOTH', moduleKey: null }],
        ]),
      }),
  } as unknown as PermissionCatalogueService;
  const ent = (enabled: boolean) =>
    ({
      checkEntitlement: () => Promise.resolve({ allowed: enabled, code: enabled ? undefined : 'MODULE_NOT_ENABLED' }),
      assertEnabled: (_t: unknown, key: string) =>
        Promise.reject(new AppError('MODULE_NOT_ENABLED', 'off', { key, upgradeHint: true })),
    }) as unknown as EntitlementService;
  const go = (method: string, enabled: boolean) => {
    const ctx = {
      getHandler: () => (Mod.prototype as unknown as Record<string, unknown>)[method],
      getClass: () => Mod,
      switchToHttp: () => ({
        getRequest: () => ({ beatplan: { tenant: { id: 't' }, authz: { permissions: new Set<string>() } } }),
      }),
    } as unknown as ExecutionContext;
    return new PermissionGuard(new Reflector(), cat, ent(enabled)).canActivate(ctx);
  };

  it('module off → MODULE_NOT_ENABLED { key, upgradeHint } instead of FORBIDDEN', async () => {
    await expect(go('tied', false)).rejects.toMatchObject({
      code: 'MODULE_NOT_ENABLED',
      details: { key: 'approvals', upgradeHint: true },
    });
  });
  it('module on but permission missing → FORBIDDEN; core permission → FORBIDDEN; mixed any-of → FORBIDDEN', async () => {
    await expect(go('tied', true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(go('core', false)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(go('mixed', false)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
