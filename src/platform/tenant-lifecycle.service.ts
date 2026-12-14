import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { TenantStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { REVOKING_STATUSES } from '../tenancy/tenant-access.js';
import { PlatformAuditService } from './platform-audit.service.js';

/**
 * Minimal organization status change (Phase 3 adds the full lifecycle state machine + wizard). Suspension / expiry
 * revokes every session and refresh token of the organization immediately (I.1 Lifecycle).
 */
@Injectable()
export class TenantLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async changeStatus(tenantId: string, status: TenantStatus, reason: string, actorId: string) {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    if (tenant.status === status) {
      throw new AppError('INVALID_TRANSITION', `Organization is already ${status}`, {
        from: tenant.status,
        to: status,
      });
    }
    // One transaction: the status change, the session / token revocation, both audit rows and the outbox event
    // commit together — a suspended organization never keeps live sessions, and a failed revoke rolls the status back.
    const revokedSessions = await this.prisma.withTenant(tenantId, async (tx) => {
      const changed = await tx.tenant.updateMany({ where: { id: tenantId, status: tenant.status }, data: { status } });
      if (changed.count !== 1) {
        throw new AppError('CONFLICT', 'Organization status changed concurrently. Reload and retry.', undefined, {
          retryable: true,
        });
      }
      await this.platformAudit.record(tx, {
        actorPlatformUserId: actorId,
        action: 'platform.tenant.status_changed',
        entity: 'tenant',
        entityId: tenantId,
        tenantId,
        before: { status: tenant.status },
        after: { status },
        reason,
      });
      let revoked = 0;
      if (REVOKING_STATUSES.includes(status)) {
        const now = new Date();
        const sessions = await tx.session.findMany({ where: { revokedAt: null }, select: { id: true } });
        const ids = sessions.map((s) => s.id);
        if (ids.length) {
          await tx.session.updateMany({
            where: { id: { in: ids } },
            data: { revokedAt: now, revokeReason: `TENANT_${status}` },
          });
          await tx.refreshToken.updateMany({
            where: { sessionId: { in: ids }, revokedAt: null },
            data: { revokedAt: now },
          });
        }
        revoked = ids.length;
      }
      await this.audit.record(tx, {
        tenantId,
        action: 'tenant.status_changed',
        entity: 'tenant',
        entityId: tenantId,
        before: { status: tenant.status },
        after: { status },
        reason,
        metadata: { revokedSessions: revoked, platformActorId: actorId },
      });
      await this.outbox.enqueue(tx, {
        tenantId,
        aggregateType: 'tenant',
        aggregateId: tenantId,
        eventType: 'tenant.status_changed',
        payload: { from: tenant.status, to: status, revokedSessions: revoked },
      });
      return revoked;
    });
    return { id: tenantId, status, revokedSessions };
  }
}
