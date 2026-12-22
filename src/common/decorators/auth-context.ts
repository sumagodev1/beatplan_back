import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { AppError } from '../errors/app-error.js';
import { RequestContext } from '../context/request-context.js';

/** Identity resolved by the guard chain — tenant and user always come from the verified token, never the body. */
export type AuthContext = {
  tenantId: string;
  tenantCode: string;
  userId: string;
  sessionId: string;
  devicePk?: string;
};

/**
 * Actor of work done outside a request (sync handlers, jobs, engine callbacks) — review L9: one helper instead of
 * ad-hoc `{ tenantCode: '', sessionId: '' }` objects. Never used for authorization decisions (no session).
 */
export function systemActor(tenantId: string, userId: string): AuthContext {
  return { tenantId, userId, tenantCode: '', sessionId: '' };
}

export function requireAuthContext(): AuthContext {
  const c = RequestContext.get();
  if (!c?.tenantId || !c.userId || !c.sessionId || !c.tenantCode) {
    throw new AppError('UNAUTHENTICATED', 'Authentication required');
  }
  return {
    tenantId: c.tenantId,
    tenantCode: c.tenantCode,
    userId: c.userId,
    sessionId: c.sessionId,
    devicePk: c.devicePk,
  };
}

export const Auth = createParamDecorator((_data: unknown, _ctx: ExecutionContext): AuthContext => requireAuthContext());
