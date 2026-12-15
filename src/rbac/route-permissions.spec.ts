import 'reflect-metadata';
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { IS_PLATFORM, IS_PUBLIC } from '../common/decorators/route-flags.js';
import { routeAuthz } from './permission.guard.js';

type Ctor = abstract new (...a: never[]) => unknown;

/** Every controller reachable from AppModule (imports walked recursively, dynamic modules included). */
function controllersOf(root: unknown): Ctor[] {
  const seen = new Set<unknown>();
  const out = new Set<Ctor>();
  const visit = (m: unknown) => {
    if (!m || seen.has(m)) return;
    seen.add(m);
    const mod = (m as { module?: unknown }).module ?? m;
    const dyn = m as { imports?: unknown[]; controllers?: Ctor[] };
    for (const c of [
      ...((Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, mod) as Ctor[] | undefined) ?? []),
      ...(dyn.controllers ?? []),
    ])
      out.add(c);
    for (const i of [
      ...((Reflect.getMetadata(MODULE_METADATA.IMPORTS, mod) as unknown[] | undefined) ?? []),
      ...(dyn.imports ?? []),
    ])
      visit(i);
  };
  visit(root);
  return [...out];
}

/**
 * Review M6: PermissionGuard is default-deny, and this test walks EVERY route so a forgotten decorator fails CI
 * before it ever reaches the guard: each tenant route (not @Public, not @PlatformRoute) declares RequirePermissions,
 * RequireAnyPermission or the explicit @AuthenticatedOnly() marker.
 */
describe('every tenant route declares its authorization (default-deny, review M6)', () => {
  const reflector = new Reflector();
  const controllers = controllersOf(AppModule);
  const routes = controllers.flatMap((c) => {
    const proto = c.prototype as Record<string, unknown>;
    return Object.getOwnPropertyNames(proto)
      .filter((n) => n !== 'constructor' && typeof proto[n] === 'function')
      .map((n) => ({ c, n, handler: proto[n] as object }))
      .filter((r) => Reflect.getMetadata(METHOD_METADATA, r.handler) !== undefined);
  });

  it('finds the controllers and routes', () => {
    expect(controllers.length).toBeGreaterThan(10);
    expect(routes.length).toBeGreaterThan(50);
  });

  it('no tenant route without RequirePermissions / RequireAnyPermission / AuthenticatedOnly', () => {
    const flag = (key: string, h: object, c: object) =>
      reflector.getAllAndOverride<boolean>(key, [h as never, c as never]) === true;
    const missing = routes
      .filter((r) => !flag(IS_PUBLIC, r.handler, r.c) && !flag(IS_PLATFORM, r.handler, r.c))
      .filter((r) => {
        const a = routeAuthz(reflector, r.handler, r.c);
        return !a.all.length && !a.anyGroups.length && !a.authenticatedOnly;
      })
      .map(
        (r) =>
          `${r.c.name}.${r.n} ${String(Reflect.getMetadata(PATH_METADATA, r.c))}/${String(Reflect.getMetadata(PATH_METADATA, r.handler))}`,
      );
    expect(missing).toEqual([]);
  });

  it('every /mobile/* route needs portal.mobile.access (audit L-2)', () => {
    const missing = routes
      .filter((r) => String(Reflect.getMetadata(PATH_METADATA, r.c)).startsWith('mobile'))
      .filter((r) => {
        const a = routeAuthz(reflector, r.handler, r.c);
        const gate = (g: string[]) => g.length === 1 && g[0] === 'portal.mobile.access';
        return !a.anyGroups.some(gate) && !a.all.includes('portal.mobile.access');
      })
      .map((r) => `${r.c.name}.${r.n}`);
    expect(missing).toEqual([]);
  });
});
