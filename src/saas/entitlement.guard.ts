import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { httpRequest, skipsTenantChain, type GuardedRequest } from '../common/guards/guard-utils.js';
import { AppError } from '../common/errors/app-error.js';
import { EntitlementService } from './entitlement.service.js';
import { ACTIVE_SUBSCRIPTION } from './module-keys.js';

export const REQUIRES_MODULE = 'beatplan:requiresModule';
/** A module key, or a resolver from the request (e.g. the sync dataset) — null / unknown = no module needed. */
export type ModuleRequirement = string | ((req: GuardedRequest) => string | null | undefined);

/**
 * Route belongs to an entitlement module: when the organization's plan / add-ons / overrides do not enable it, the
 * request is refused with 403 MODULE_NOT_ENABLED (expired subscription → 403 SUBSCRIPTION_EXPIRED).
 */
export const RequiresModule = (...modules: ModuleRequirement[]) => SetMetadata(REQUIRES_MODULE, modules);

/**
 * Guard chain step "entitlement / quota" (CLAUDE.md order): runs after the permission / role guard and before
 * validation (pipes / handler parsing). Uses the tenant row loaded by TenantGuard, so the entitlement cache key
 * (entitlement_version) is always current.
 */
@Injectable()
export class EntitlementGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlements: EntitlementService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const required = this.reflector.getAllAndMerge<ModuleRequirement[]>(REQUIRES_MODULE, [
      ctx.getClass(),
      ctx.getHandler(),
    ]);
    if (!required.length) return true;
    const req = httpRequest(ctx);
    const tenant = req.beatplan?.tenant;
    if (!tenant) return true; // TenantGuard already refused unauthenticated tenant routes.
    for (const r of required) {
      const key = typeof r === 'string' ? r : r(req);
      if (!key) continue;
      if (key === ACTIVE_SUBSCRIPTION) {
        // Core configuration (no module): only while the subscription is active. Own code, never mapped to
        // MODULE_NOT_ENABLED / FORBIDDEN (D7).
        if (!(await this.entitlements.snapshot(tenant)).subscriptionActive) {
          throw new AppError('SUBSCRIPTION_EXPIRED', 'The subscription of your organization has expired', {
            key: 'subscription',
            upgradeHint: false,
          });
        }
        continue;
      }
      await this.entitlements.assertEnabled(tenant, key);
    }
    return true;
  }
}
