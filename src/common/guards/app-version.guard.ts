import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppVersionService } from '../../app-config/app-version.service.js';
import { RequestContext } from '../context/request-context.js';
import { httpRequest, skipsTenantChain } from './guard-utils.js';

/**
 * F.1 step: app version / maintenance. Mobile (X-App-Platform android/ios + X-App-Build): build below the effective
 * minimum or blocked → FORCE_UPDATE_REQUIRED (426); active maintenance (legacy flag, global window or this tenant's
 * window) → MAINTENANCE_BLOCKED (503); recommended update passes. Web: only windows that list `web` apply.
 */
@Injectable()
export class AppVersionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly versions: AppVersionService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const req = httpRequest(ctx);
    const tenantId = RequestContext.get()?.tenantId ?? null;
    const client = this.versions.parseClient(req.header('x-app-platform'), req.header('x-app-build'));
    if (!client) {
      await this.versions.enforceWeb(tenantId);
      return true;
    }
    RequestContext.set({ platform: client.platform, appBuild: client.build });
    await this.versions.enforce(client, tenantId);
    return true;
  }
}
