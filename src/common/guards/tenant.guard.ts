import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../prisma/prisma.service.js';
import { TenantDirectoryService } from '../../tenancy/tenant-directory.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../errors/app-error.js';
import { httpRequest, isPublicRoute } from './guard-utils.js';

/**
 * F.1 step: resolve tenant — ONLY from the verified token (tid claim). Body / query / X-Organization-Code are never
 * used to pick the tenant. Also confirms the session is live and the user is active inside that tenant (RLS tx).
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tenants: TenantDirectoryService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (isPublicRoute(this.reflector, ctx)) return true;
    const c = RequestContext.get();
    if (!c?.tenantId || !c.userId || !c.sessionId) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    const { tenantId, userId, sessionId } = c;

    const tenant = await this.tenants.findById(tenantId);
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');

    const session = await this.prisma.withTenant(tenantId, (tx) =>
      tx.session.findFirst({
        where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: new Date() } },
        select: { id: true, deviceId: true },
      }),
    );
    if (!session) throw new AppError('UNAUTHENTICATED', 'Session is no longer valid');
    const user = await this.prisma.withTenant(tenantId, (tx) =>
      tx.user.findFirst({ where: { id: userId }, select: { status: true } }),
    );
    if (user?.status !== 'ACTIVE') throw new AppError('UNAUTHENTICATED', 'User is not active');

    RequestContext.set({ tenantCode: tenant.code });
    const req = httpRequest(ctx);
    req.beatplan = { ...req.beatplan, tenant, sessionDeviceId: session.deviceId };
    return true;
  }
}
