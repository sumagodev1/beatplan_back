import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { assertTenantOperational } from '../../tenancy/tenant-access.js';
import { AppError } from '../errors/app-error.js';
import { httpRequest, isPublicRoute } from './guard-utils.js';

/** F.1 step: organization lifecycle (SUSPENDED / ARCHIVED → TENANT_SUSPENDED, EXPIRED → SUBSCRIPTION_EXPIRED). */
@Injectable()
export class OrgStatusGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (isPublicRoute(this.reflector, ctx)) return true;
    const tenant = httpRequest(ctx).beatplan?.tenant;
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    assertTenantOperational(tenant.status);
    return true;
  }
}
