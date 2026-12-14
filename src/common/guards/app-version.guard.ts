import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppVersionService } from '../../app-config/app-version.service.js';
import { RequestContext } from '../context/request-context.js';
import { httpRequest, isPublicRoute } from './guard-utils.js';

/**
 * F.1 step: app version / maintenance for mobile clients (X-App-Platform + X-App-Build).
 * build < minimumSupportedBuild or in blockedBuilds → FORCE_UPDATE_REQUIRED (426); maintenanceMode →
 * MAINTENANCE_BLOCKED (503); build < latestBuild (recommended) passes. Web clients send no platform header.
 */
@Injectable()
export class AppVersionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly versions: AppVersionService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(this.reflector, ctx)) return true;
    const req = httpRequest(ctx);
    const client = this.versions.parseClient(req.header('x-app-platform'), req.header('x-app-build'));
    if (!client) return true;
    RequestContext.set({ platform: client.platform, appBuild: client.build });
    await this.versions.enforce(client);
    return true;
  }
}
