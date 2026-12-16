import { type CanActivate, type ExecutionContext, Injectable, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from '../common/errors/app-error.js';
import { httpRequest, skipsTenantChain } from '../common/guards/guard-utils.js';
import { RequestContext } from '../common/context/request-context.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { type CatalogueEntry, PermissionCatalogueService } from './catalogue.service.js';
import { permissionAllowsChannel } from './channel.js';
import { AUTHENTICATED_ONLY, REQUIRE_ANY_PERMISSION, REQUIRE_PERMISSIONS } from './decorators.js';

/** Declared authorization of a route: all-of keys, any-of groups (class + method, AND-ed) and the explicit marker. */
export type RouteAuthz = { all: string[]; anyGroups: string[][]; authenticatedOnly: boolean };

export function routeAuthz(reflector: Reflector, handler: object, cls: object): RouteAuthz {
  const all = reflector.getAllAndMerge<string[]>(REQUIRE_PERMISSIONS, [handler as never, cls as never]) ?? [];
  const anyGroups = [handler, cls]
    .map((t) => reflector.get<string[] | undefined>(REQUIRE_ANY_PERMISSION, t as never))
    .filter((g): g is string[] => !!g && g.length > 0);
  const authenticatedOnly =
    reflector.getAllAndOverride<boolean>(AUTHENTICATED_ONLY, [handler as never, cls as never]) === true;
  return { all, anyGroups, authenticatedOnly };
}

/**
 * F.1 step "permission" (after ChannelGuard): the effective permissions loaded by TenantGuard (database, cached by
 * version) must hold the route's permissions. Missing → 403 FORBIDDEN details.permission; held, but the permission's
 * catalogue channel does not include the request channel → 403 CHANNEL_NOT_ALLOWED details.permission.
 * Default-deny (review M6): a tenant route that declares nothing is refused; open-to-every-user routes carry
 * @AuthenticatedOnly(). Any-of groups of the class and the method are AND-ed (review M7).
 * Module-tied permissions (PHASE6_CONTRACT §11.10.4): when a missing permission belongs to an entitlement module that
 * is not enabled (or the subscription has expired), the entitlement error is answered instead of FORBIDDEN — the
 * permission is missing BECAUSE the module is off — so every route of a disabled module answers 403
 * MODULE_NOT_ENABLED { key, upgradeHint } whether or not its permission is module-bound.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly catalogue: PermissionCatalogueService,
    @Optional() private readonly entitlements?: EntitlementService,
  ) {}

  /** Throws the entitlement error when EVERY one of the missing keys is tied to a module that is not available. */
  private async moduleFirst(
    req: ReturnType<typeof httpRequest>,
    byKey: ReadonlyMap<string, CatalogueEntry>,
    missing: readonly string[],
  ): Promise<void> {
    const tenant = req.beatplan?.tenant;
    if (!this.entitlements || !tenant || !missing.length) return;
    const modules = missing.map((k) => byKey.get(k)?.moduleKey ?? null);
    if (modules.some((m) => !m)) return;
    for (const m of new Set(modules as string[])) {
      if ((await this.entitlements.checkEntitlement(tenant, m)).allowed) return;
    }
    await this.entitlements.assertEnabled(tenant, modules[0]!);
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const { all, anyGroups, authenticatedOnly } = routeAuthz(this.reflector, ctx.getHandler(), ctx.getClass());
    const req = httpRequest(ctx);
    const authz = req.beatplan?.authz;
    if (!authz) throw new AppError('FORBIDDEN', 'You do not have access to this function');
    if (!all.length && !anyGroups.length) {
      if (authenticatedOnly) return true;
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { reason: 'NO_PERMISSION_DECLARED' });
    }
    const channel = RequestContext.get()?.channel ?? 'WEB';
    const cat = await this.catalogue.load();
    const onChannel = (k: string) => {
      const e = cat.byKey.get(k);
      return !!e && permissionAllowsChannel(e.channel, channel);
    };
    for (const k of all) {
      if (!authz.permissions.has(k)) {
        await this.moduleFirst(req, cat.byKey, [k]);
        throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: k });
      }
      if (!onChannel(k)) {
        throw new AppError('CHANNEL_NOT_ALLOWED', 'This function is not available on this channel', {
          permission: k,
          channel,
        });
      }
    }
    for (const any of anyGroups) {
      const held = any.filter((k) => authz.permissions.has(k));
      if (!held.length) {
        await this.moduleFirst(req, cat.byKey, any);
        throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: any[0], anyOf: any });
      }
      if (!held.some(onChannel)) {
        throw new AppError('CHANNEL_NOT_ALLOWED', 'This function is not available on this channel', {
          permission: held[0],
          channel,
        });
      }
    }
    return true;
  }
}
