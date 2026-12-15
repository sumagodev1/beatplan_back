import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Tenant } from '../../generated/prisma/client.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { IS_PLATFORM, IS_PUBLIC } from '../decorators/route-flags.js';

export type GuardedRequest = Request & {
  beatplan?: {
    tenant?: Tenant;
    sessionDeviceId?: string | null;
    sessionChannel?: string;
    /** Effective authorization of the caller (TenantGuard; database, cached by version) */
    authz?: EffectiveAuthz;
    locationDisclosureAccepted?: boolean;
    platformRoles?: string[];
  };
};

export function isPlatformRoute(reflector: Reflector, ctx: ExecutionContext): boolean {
  return reflector.getAllAndOverride<boolean>(IS_PLATFORM, [ctx.getHandler(), ctx.getClass()]) === true;
}

/** Tenant guard chain (auth → tenant → org status → version → device → channel → permission) is skipped. */
export function skipsTenantChain(reflector: Reflector, ctx: ExecutionContext): boolean {
  return isPublicRoute(reflector, ctx) || isPlatformRoute(reflector, ctx);
}

export function isPublicRoute(reflector: Reflector, ctx: ExecutionContext): boolean {
  return reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]) === true;
}

export function flag(reflector: Reflector, ctx: ExecutionContext, key: string): boolean {
  return reflector.getAllAndOverride<boolean>(key, [ctx.getHandler(), ctx.getClass()]) === true;
}

export function httpRequest(ctx: ExecutionContext): GuardedRequest {
  return ctx.switchToHttp().getRequest<GuardedRequest>();
}
