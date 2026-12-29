import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { TenantStatus } from '../generated/prisma/enums.js';
import { dropFilesOf } from '../insights/exports/export-job.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { isTenantOperating } from '../tenancy/tenant-access.js';

/** PLATFORM_USER = a Super Admin request; SYSTEM = a platform job (e.g. subscription expiry). */
export type LifecycleActor = { type: 'PLATFORM_USER'; id: string } | { type: 'SYSTEM'; job: string };

const labels = (j: unknown): Record<string, string> =>
  j && typeof j === 'object'
    ? Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};

/**
 * Organization lifecycle state machine (I.1 Lifecycle, S04-102..107, C-7). Allowed transitions are DATA
 * (tenant_status_transitions); anything else → 409 INVALID_TRANSITION with the allowed targets. Every change writes
 * tenant_status_history, the platform audit, the tenant audit and an outbox event in ONE transaction; transitions
 * flagged revokes_sessions (suspend / expire) revoke every session and refresh token of the organization in that
 * same transaction. The first transition to ACTIVE stamps activated_at (tenant_code immutable from then on).
 */
@Injectable()
export class TenantLifecycleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  listTransitions() {
    return this.prisma.client.tenantStatusTransition
      .findMany({ orderBy: [{ fromStatus: 'asc' }, { toStatus: 'asc' }] })
      .then((rows) => rows.map((r) => ({ ...r, labels: labels(r.labels) })));
  }

  async allowedFrom(status: TenantStatus) {
    const rows = await this.prisma.client.tenantStatusTransition.findMany({
      where: { fromStatus: status },
      orderBy: { toStatus: 'asc' },
    });
    return rows.map((r) => ({
      toStatus: r.toStatus,
      action: r.action,
      revokesSessions: r.revokesSessions,
      requiresReason: r.requiresReason,
      requiresActiveSubscription: r.requiresActiveSubscription,
      labels: labels(r.labels),
    }));
  }

  async changeStatus(tenantId: string, to: TenantStatus, reason: string | null, actor: LifecycleActor) {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    const result = await this.prisma.withTenant(tenantId, (tx) =>
      this.changeStatusInTx(tx, tenantId, tenant.status, to, reason, actor),
    );
    return {
      id: tenantId,
      fromStatus: tenant.status,
      status: to,
      action: result.action,
      revokedSessions: result.revoked,
    };
  }

  /** Runs inside the caller's withTenant(tenantId) transaction (used by jobs that change other rows too). */
  async changeStatusInTx(
    tx: Tx,
    tenantId: string,
    from: TenantStatus,
    to: TenantStatus,
    reason: string | null,
    actor: LifecycleActor,
  ): Promise<{ action: string; revoked: number }> {
    const transition =
      from === to
        ? null
        : await tx.tenantStatusTransition.findUnique({
            where: { fromStatus_toStatus: { fromStatus: from, toStatus: to } },
          });
    if (!transition) {
      const allowed = await tx.tenantStatusTransition.findMany({
        where: { fromStatus: from },
        select: { toStatus: true },
      });
      throw new AppError(
        'INVALID_TRANSITION',
        from === to ? `Organization is already ${to}` : `Organization cannot move from ${from} to ${to}`,
        { from, to, allowed: allowed.map((a) => a.toStatus) },
      );
    }
    if (transition.requiresReason && !reason?.trim()) {
      throw new AppError('VALIDATION_FAILED', 'A reason is required for this change', [
        { path: 'reason', message: 'required' },
      ]);
    }
    if (transition.requiresActiveSubscription) {
      // Data flag on the transition (C-M3): e.g. reactivation to ACTIVE needs a current subscription, otherwise the
      // organization would be "active" while every module answers SUBSCRIPTION_EXPIRED. Renew / assign first.
      const current = await tx.tenantSubscription.findFirst({
        where: { tenantId, status: { in: ['TRIAL', 'ACTIVE'] } },
        select: { id: true },
      });
      if (!current) {
        throw new AppError(
          'INVALID_TRANSITION',
          'The organization has no current subscription; renew or assign a plan first',
          { from, to, reason: 'NO_CURRENT_SUBSCRIPTION' },
        );
      }
    }
    const now = new Date();
    const changed = await tx.tenant.updateMany({
      where: { id: tenantId, status: from },
      data: { status: to },
    });
    if (changed.count !== 1) {
      throw new AppError('CONFLICT', 'Organization status changed concurrently. Reload and retry.', undefined, {
        retryable: true,
      });
    }
    if (to === 'ACTIVE') {
      await tx.tenant.updateMany({ where: { id: tenantId, activatedAt: null }, data: { activatedAt: now } });
    }
    let revoked = 0;
    if (transition.revokesSessions) {
      // Set-based revocation (C-L5): no id list in memory, however many sessions the organization has.
      await tx.refreshToken.updateMany({
        where: { revokedAt: null },
        data: { revokedAt: now },
      });
      revoked = (
        await tx.session.updateMany({
          where: { revokedAt: null },
          data: { revokedAt: now, revokeReason: `TENANT_${to}` },
        })
      ).count;
    }
    // the files of finished exports go at once (PHASE11_CONTRACT §6.6)
    if (!isTenantOperating(to)) await dropFilesOf(tx, tenantId, 'ACCESS_LOST');
    const platformActorId = actor.type === 'PLATFORM_USER' ? actor.id : null;
    await tx.tenantStatusHistory.create({
      data: {
        tenantId,
        fromStatus: from,
        toStatus: to,
        action: transition.action,
        reason,
        actorType: actor.type,
        actorPlatformUserId: platformActorId,
      },
    });
    const metadata = { revokedSessions: revoked, ...(actor.type === 'SYSTEM' ? { job: actor.job } : {}) };
    await this.platformAudit.record(tx, {
      actorPlatformUserId: platformActorId,
      action: 'platform.tenant.status_changed',
      entity: 'tenant',
      entityId: tenantId,
      tenantId,
      before: { status: from },
      after: { status: to },
      reason,
      metadata: { ...metadata, transition: transition.action },
    });
    await this.audit.record(tx, {
      tenantId,
      action: 'tenant.status_changed',
      entity: 'tenant',
      entityId: tenantId,
      before: { status: from },
      after: { status: to },
      reason,
      metadata: { ...metadata, platformActorId },
    });
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'tenant',
      aggregateId: tenantId,
      eventType: 'tenant.status_changed',
      payload: { from, to, action: transition.action, revokedSessions: revoked },
    });
    return { action: transition.action, revoked };
  }

  async history(tenantId: string, page: number, pageSize: number) {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const [rows, total] = await Promise.all([
        tx.tenantStatusHistory.findMany({
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        tx.tenantStatusHistory.count(),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          fromStatus: r.fromStatus,
          toStatus: r.toStatus,
          action: r.action,
          reason: r.reason,
          actorType: r.actorType as 'PLATFORM_USER' | 'SYSTEM',
          actorPlatformUserId: r.actorPlatformUserId,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }
}
