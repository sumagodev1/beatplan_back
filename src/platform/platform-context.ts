import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';

export type PlatformAuthContext = { platformUserId: string; sessionId: string };

export function requirePlatformContext(): PlatformAuthContext {
  const c = RequestContext.get();
  if (!c?.platformUserId || !c.platformSessionId) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  return { platformUserId: c.platformUserId, sessionId: c.platformSessionId };
}

export const PlatformAuth = createParamDecorator((_d: unknown, _ctx: ExecutionContext): PlatformAuthContext =>
  requirePlatformContext(),
);
