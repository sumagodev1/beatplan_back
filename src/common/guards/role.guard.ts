import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { REQUIRE_ROLES } from '../decorators/route-flags.js';
import { AppError } from '../errors/app-error.js';
import { httpRequest, skipsTenantChain } from './guard-utils.js';

/**
 * Interim authorization step (placeholder for the Phase 4 permission / data-scope guards): routes marked
 * @RequireRoles(...) need one of the listed role keys (role keys are seeded data).
 */
@Injectable()
export class RoleGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const required = this.reflector.getAllAndOverride<string[] | undefined>(REQUIRE_ROLES, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!required?.length) return true;
    const have = httpRequest(ctx).beatplan?.roleKeys ?? [];
    if (!required.some((r) => have.includes(r))) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function');
    }
    return true;
  }
}
