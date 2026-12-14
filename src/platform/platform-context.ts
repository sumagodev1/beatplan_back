import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import { httpRequest } from '../common/guards/guard-utils.js';

export type PlatformAuthContext = { platformUserId: string; sessionId: string; roles: string[] };

export function requirePlatformContext(roles: string[] = []): PlatformAuthContext {
  const c = RequestContext.get();
  if (!c?.platformUserId || !c.platformSessionId) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  return { platformUserId: c.platformUserId, sessionId: c.platformSessionId, roles };
}

/** Caller of a platform route; `roles` are the platform role keys PlatformGuard loaded for this request. */
export const PlatformAuth = createParamDecorator((_d: unknown, ctx: ExecutionContext): PlatformAuthContext =>
  requirePlatformContext(httpRequest(ctx).beatplan?.platformRoles ?? []),
);
