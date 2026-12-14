import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TokenService } from '../../auth/token.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../errors/app-error.js';
import { httpRequest, skipsTenantChain } from './guard-utils.js';

/** F.1 step: authenticate (JWT access token, 15 min). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const header = httpRequest(ctx).header('authorization') ?? '';
    const [scheme, token] = header.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new AppError('UNAUTHENTICATED', 'Missing bearer token');
    }
    const claims = await this.tokens.verifyAccess(token);
    RequestContext.set({ userId: claims.sub, tenantId: claims.tid, sessionId: claims.sid });
    return true;
  }
}
