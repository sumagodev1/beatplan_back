import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TokenService } from '../auth/token.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { PLATFORM_ROLES } from '../common/decorators/route-flags.js';
import { AppError, unauthenticated } from '../common/errors/app-error.js';
import { httpRequest, isPlatformRoute, isPublicRoute } from '../common/guards/guard-utils.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { isMobilePlatformHeader } from '../security/channels.js';

/**
 * Platform boundary (S04-050/059/062/675). Runs only on @PlatformRoute() controllers:
 * 1. Super Admin is WEB ONLY — any X-App-Platform android/ios → CHANNEL_NOT_ALLOWED (also on login).
 * 2. Non-public routes need a PLATFORM access token (audience `platform`, separate secret): a tenant token fails
 *    verification → 401. The platform session must be live and the platform user ACTIVE.
 * 3. @PlatformRoles(...) → one of the platform role keys.
 */
@Injectable()
export class PlatformGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (!isPlatformRoute(this.reflector, ctx)) return true;
    const req = httpRequest(ctx);
    if (isMobilePlatformHeader(req.header('x-app-platform'))) {
      throw new AppError('CHANNEL_NOT_ALLOWED', 'Platform administration is available on the web only', {
        channel: 'MOBILE',
        allowed: ['WEB'],
      });
    }
    if (isPublicRoute(this.reflector, ctx)) return true;

    const [scheme, token] = (req.header('authorization') ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw new AppError('UNAUTHENTICATED', 'Missing bearer token');
    const claims = await this.tokens.verifyPlatformAccess(token);
    const session = await this.prisma.client.platformSession.findFirst({
      where: { id: claims.sid, platformUserId: claims.sub },
      include: { user: { select: { status: true, roleKeys: true } } },
    });
    if (!session) throw unauthenticated('TOKEN_INVALID', 'Session is no longer valid');
    if (session.revokedAt) {
      throw session.revokeReason === 'REFRESH_TOKEN_REUSE'
        ? unauthenticated('REFRESH_TOKEN_REUSE', 'Session revoked after refresh token reuse. Please sign in again.')
        : unauthenticated('SESSION_REVOKED', 'Session revoked. Please sign in again.');
    }
    if (session.expiresAt <= new Date())
      throw unauthenticated('SESSION_EXPIRED', 'Session expired. Please sign in again.');
    if (session.user.status !== 'ACTIVE') throw new AppError('ACCOUNT_INACTIVE', 'This account is not active');
    const required = this.reflector.getAllAndOverride<string[] | undefined>(PLATFORM_ROLES, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (required?.length && !required.some((r) => session.user.roleKeys.includes(r))) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function');
    }
    RequestContext.set({ platformUserId: claims.sub, platformSessionId: claims.sid, channel: 'WEB' });
    req.beatplan = { ...req.beatplan, platformRoles: session.user.roleKeys };
    return true;
  }
}
