import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppError } from '../common/errors/app-error.js';
import { httpRequest, skipsTenantChain } from '../common/guards/guard-utils.js';
import { RequestContext } from '../common/context/request-context.js';
import { PermissionCatalogueService } from './catalogue.service.js';
import { permissionAllowsChannel } from './channel.js';
import { REQUIRE_ANY_PERMISSION, REQUIRE_LOCATION_DISCLOSURE, REQUIRE_PERMISSIONS } from './decorators.js';

/**
 * F.1 step "permission" (after ChannelGuard): the effective permissions loaded by TenantGuard (database, cached by
 * version) must hold the route's permissions. Missing → 403 FORBIDDEN details.permission; held, but the permission's
 * catalogue channel does not include the request channel → 403 CHANNEL_NOT_ALLOWED details.permission.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly catalogue: PermissionCatalogueService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const targets = [ctx.getHandler(), ctx.getClass()];
    const all = this.reflector.getAllAndMerge<string[]>(REQUIRE_PERMISSIONS, targets);
    const any = this.reflector.getAllAndOverride<string[] | undefined>(REQUIRE_ANY_PERMISSION, targets) ?? [];
    const disclosure = this.reflector.getAllAndOverride<boolean>(REQUIRE_LOCATION_DISCLOSURE, targets) === true;
    const req = httpRequest(ctx);
    if (!all.length && !any.length && !disclosure) return true;
    const authz = req.beatplan?.authz;
    if (!authz) throw new AppError('FORBIDDEN', 'You do not have access to this function');
    const channel = RequestContext.get()?.channel ?? 'WEB';
    const cat = await this.catalogue.load();
    const onChannel = (k: string) => {
      const e = cat.byKey.get(k);
      return !!e && permissionAllowsChannel(e.channel, channel);
    };
    for (const k of all) {
      if (!authz.permissions.has(k)) {
        throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: k });
      }
      if (!onChannel(k)) {
        throw new AppError('CHANNEL_NOT_ALLOWED', 'This function is not available on this channel', {
          permission: k,
          channel,
        });
      }
    }
    if (any.length) {
      const held = any.filter((k) => authz.permissions.has(k));
      if (!held.length) {
        throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: any[0], anyOf: any });
      }
      if (!held.some(onChannel)) {
        throw new AppError('CHANNEL_NOT_ALLOWED', 'This function is not available on this channel', {
          permission: held[0],
          channel,
        });
      }
    }
    if (disclosure && !req.beatplan?.locationDisclosureAccepted) {
      throw new AppError('FORBIDDEN', 'Accept the location disclosure first', { reason: 'LOCATION_DISCLOSURE' });
    }
    return true;
  }
}
