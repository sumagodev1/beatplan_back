import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { assertTenantAccessible, assertTenantWritable } from '../../tenancy/tenant-access.js';
import { ALLOW_ARCHIVED_WRITE } from '../decorators/route-flags.js';
import { AppError } from '../errors/app-error.js';
import { flag, httpRequest, skipsTenantChain } from './guard-utils.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * F.1 step: organization lifecycle. SUSPENDED / EXPIRED → TENANT_SUSPENDED (details.status);
 * ARCHIVED → read-only: GET allowed, writes → TENANT_SUSPENDED details.status ARCHIVED (except session/device
 * housekeeping routes marked @AllowArchivedWrite()).
 */
@Injectable()
export class OrgStatusGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const req = httpRequest(ctx);
    const tenant = req.beatplan?.tenant;
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    if (READ_METHODS.has(req.method.toUpperCase()) || flag(this.reflector, ctx, ALLOW_ARCHIVED_WRITE)) {
      assertTenantAccessible(tenant.status);
    } else {
      assertTenantWritable(tenant.status);
    }
    return true;
  }
}
