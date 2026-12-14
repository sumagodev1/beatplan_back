import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { Tenant } from '../../generated/prisma/client.js';
import { IS_PUBLIC } from '../decorators/route-flags.js';

export type GuardedRequest = Request & {
  beatplan?: { tenant?: Tenant; sessionDeviceId?: string | null };
};

export function isPublicRoute(reflector: Reflector, ctx: ExecutionContext): boolean {
  return reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()]) === true;
}

export function flag(reflector: Reflector, ctx: ExecutionContext, key: string): boolean {
  return reflector.getAllAndOverride<boolean>(key, [ctx.getHandler(), ctx.getClass()]) === true;
}

export function httpRequest(ctx: ExecutionContext): GuardedRequest {
  return ctx.switchToHttp().getRequest<GuardedRequest>();
}
