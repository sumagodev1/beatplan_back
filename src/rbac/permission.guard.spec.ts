import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import type { PermissionCatalogueService } from './catalogue.service.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from './decorators.js';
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
