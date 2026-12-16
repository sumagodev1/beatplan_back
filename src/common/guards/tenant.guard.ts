import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuthzService } from '../../rbac/authz.service.js';
import { DisclosureService } from '../../rbac/disclosure.service.js';
import { assertTenantAccessible } from '../../tenancy/tenant-access.js';
import { TenantDirectoryService } from '../../tenancy/tenant-directory.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError, unauthenticated } from '../errors/app-error.js';
import { httpRequest, skipsTenantChain } from './guard-utils.js';
import { revokedSessionError } from './session-state.js';

export { DEVICE_REVOKED_REASON } from './session-state.js';

/**
 * F.1 step: resolve tenant — ONLY from the verified token (tid claim). Body / query / X-Organization-Code are never
 * used to pick the tenant. Also confirms the session is live and the user is active inside that tenant (RLS tx),
 * and loads the session channel + the effective authorization (AuthzService) for the channel / permission guards.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tenants: TenantDirectoryService,
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly disclosure: DisclosureService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const c = RequestContext.get();
    if (!c?.tenantId || !c.userId || !c.sessionId) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    const { tenantId, userId, sessionId } = c;

    const tenant = await this.tenants.findById(tenantId);
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    // Suspended / expired organizations answer TENANT_SUSPENDED even though their sessions are already revoked,
    // so clients show the organization state screen instead of a login loop.
    assertTenantAccessible(tenant.status);

    const found = await this.prisma.withTenant(tenantId, async (tx) => {
      const session = await tx.session.findFirst({ where: { id: sessionId, userId } });
      if (!session) return { kind: 'error', error: unauthenticated('TOKEN_INVALID', 'Session not found') } as const;
      // A session killed by a device revoke answers DEVICE_REVOKED (+ wipe) while the device is still revoked, so the
      // app wipes instead of re-login (contract C10); every other revoke is SESSION_REVOKED / REFRESH_TOKEN_REUSE.
      if (session.revokedAt) return { kind: 'error', error: await revokedSessionError(tx, session) } as const;
      if (session.expiresAt <= new Date()) {
        return {
          kind: 'error',
          error: unauthenticated('SESSION_EXPIRED', 'Session expired. Please sign in again.'),
        } as const;
      }
      const user = await tx.user.findFirst({
        where: { id: userId },
        select: { status: true, version: true, locationDisclosureAcceptedAt: true, locationDisclosureVersion: true },
      });
      return { kind: 'ok', session, user } as const;
    });
    if (found.kind === 'error') throw found.error;
    if (!found.user) throw new AppError('UNAUTHENTICATED', 'User not found');
    if (found.user.status !== 'ACTIVE') {
      throw new AppError('ACCOUNT_INACTIVE', 'This account is not active', { status: found.user.status });
    }

    const authz = await this.authz.get(tenant, userId, found.user.version);
    RequestContext.set({
      tenantCode: tenant.code,
      dataScope: authz.dataScope,
      scopes: authz.scopes,
      roleKeys: authz.roles.map((r) => r.key),
    });
    const req = httpRequest(ctx);
    req.beatplan = {
      ...req.beatplan,
      tenant,
      sessionDeviceId: found.session.deviceId,
      sessionChannel: found.session.channel,
      authz,
      locationDisclosureAccepted: await this.disclosure.accepted(found.user),
    };
    return true;
  }
}
