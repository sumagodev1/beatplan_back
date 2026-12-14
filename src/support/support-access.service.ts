import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { SupportGrantRequest } from '../contracts/support.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { logger, maskMobile } from '../common/logging/logger.js';
import { NotificationAdapter } from '../common/notify/notification.adapter.js';
import type { SupportAccessGrant } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PLATFORM_SUPPORT, SUPER_ADMIN } from '../platform/platform-roles.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';

const isActive = (g: SupportAccessGrant, now = new Date()) => !g.revokedAt && g.startsAt <= now && g.expiresAt > now;

/**
 * Support access (I.1 "Support access: time-boxed, reason-required, audited, read-only, visible to the tenant org
 * admin"; S04-147). A Super Admin grants a platform user read-only access to one organization for 15–480 minutes.
 * Support views check an active grant of the CALLER on every request and are audited; there are no support write
 * endpoints. The Org Admin is notified, sees every grant and can revoke it at any time.
 */
@Injectable()
export class SupportAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
    private readonly notifier: NotificationAdapter,
  ) {}

  private async rows(grants: SupportAccessGrant[]) {
    const names = new Map(
      (
        await this.prisma.client.platformUser.findMany({
          where: { id: { in: [...new Set(grants.map((g) => g.platformUserId))] } },
          select: { id: true, fullName: true },
        })
      ).map((u) => [u.id, u.fullName]),
    );
    const now = new Date();
    return grants.map((g) => ({
      id: g.id,
      tenantId: g.tenantId,
      platformUserId: g.platformUserId,
      platformUserName: names.get(g.platformUserId) ?? null,
      grantedBy: g.grantedBy,
      scope: 'READ_ONLY' as const,
      reason: g.reason,
      ticketRef: g.ticketRef,
      startsAt: g.startsAt.toISOString(),
      expiresAt: g.expiresAt.toISOString(),
      revokedAt: g.revokedAt?.toISOString() ?? null,
      revokedByType: g.revokedByType,
      revokeReason: g.revokeReason,
      lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
      active: isActive(g, now),
      createdAt: g.createdAt.toISOString(),
    }));
  }

  private async tenant(tenantId: string) {
    const t = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    return t;
  }

  async grant(tenantId: string, input: z.infer<typeof SupportGrantRequest>, grantedBy: string) {
    const tenant = await this.tenant(tenantId);
    const granteeId = input.platformUserId ?? grantedBy;
    const grantee = await this.prisma.client.platformUser.findUnique({ where: { id: granteeId } });
    if (
      !grantee ||
      grantee.status !== 'ACTIVE' ||
      !grantee.roleKeys.some((r) => r === SUPER_ADMIN || r === PLATFORM_SUPPORT)
    ) {
      throw new AppError('VALIDATION_FAILED', 'Grantee must be an active Super Admin or support user', [
        { path: 'platformUserId', message: 'not eligible' },
      ]);
    }
    const now = new Date();
    const grant = await this.prisma.withTenant(tenantId, async (tx) => {
      // One open grant per (platform user, organization): serialized per pair, a second one → 409 CONFLICT.
      await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`support-grant:${tenantId}:${granteeId}`}, 0))) l`;
      const open = await tx.supportAccessGrant.findFirst({
        where: { platformUserId: granteeId, revokedAt: null, expiresAt: { gt: now } },
        select: { id: true, expiresAt: true },
      });
      if (open) {
        throw new AppError('CONFLICT', 'This user already has an active support grant for this organization', {
          reason: 'ACTIVE_GRANT_EXISTS',
          grantId: open.id,
          expiresAt: open.expiresAt.toISOString(),
        });
      }
      const g = await tx.supportAccessGrant.create({
        data: {
          tenantId,
          platformUserId: granteeId,
          grantedBy,
          reason: input.reason,
          ticketRef: input.ticketRef ?? null,
          startsAt: now,
          expiresAt: new Date(now.getTime() + input.durationMinutes * 60_000),
        },
      });
      const after = { platformUserId: granteeId, expiresAt: g.expiresAt.toISOString(), ticketRef: g.ticketRef };
      await this.platformAudit.record(tx, {
        actorPlatformUserId: grantedBy,
        action: 'platform.support_access.granted',
        entity: 'support_access_grant',
        entityId: g.id,
        tenantId,
        after,
        reason: input.reason,
      });
      await this.audit.record(tx, {
        tenantId,
        action: 'support_access.granted',
        entity: 'support_access_grant',
        entityId: g.id,
        after,
        reason: input.reason,
        metadata: { platformActorId: grantedBy },
      });
      return g;
    });
    const to = tenant.contactEmail;
    if (to) {
      try {
        await this.notifier.send({
          tenantId,
          channel: 'EMAIL',
          to,
          template: 'support_access.granted',
          subject: 'Sumago support has read-only access to your organization',
          text:
            `${grantee.fullName} (Sumago support) can view ${tenant.name} read-only until ` +
            `${grant.expiresAt.toISOString()}. Reason: ${input.reason}. You can revoke this access in Settings.`,
          data: { grantId: grant.id, expiresAt: grant.expiresAt.toISOString() },
        });
      } catch (err) {
        logger.warn({ err, tenantId }, 'support access notification failed');
      }
    }
    return (await this.rows([grant]))[0]!;
  }

  async list(tenantId: string, page: number, pageSize: number) {
    await this.tenant(tenantId);
    const [rows, total] = await this.prisma.withTenant(tenantId, (tx) =>
      Promise.all([
        tx.supportAccessGrant.findMany({ orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
        tx.supportAccessGrant.count(),
      ]),
    );
    return { total, items: await this.rows(rows) };
  }

  async revoke(
    tenantId: string,
    grantId: string,
    reason: string,
    by: { type: 'PLATFORM_USER'; id: string } | { type: 'TENANT_USER'; id: string },
  ) {
    const updated = await this.prisma.withTenant(tenantId, async (tx) => {
      const g = await tx.supportAccessGrant.findFirst({ where: { id: grantId } });
      if (!g) throw new AppError('NOT_FOUND', 'Support access grant not found');
      if (g.revokedAt) throw new AppError('INVALID_TRANSITION', 'Support access was already revoked');
      const u = await tx.supportAccessGrant.update({
        where: { id: g.id },
        data: { revokedAt: new Date(), revokedByType: by.type, revokedBy: by.id, revokeReason: reason },
      });
      const after = { revokedByType: by.type, expired: g.expiresAt <= new Date() };
      await this.platformAudit.record(tx, {
        actorPlatformUserId: by.type === 'PLATFORM_USER' ? by.id : null,
        action: 'platform.support_access.revoked',
        entity: 'support_access_grant',
        entityId: g.id,
        tenantId,
        after,
        reason,
        metadata: by.type === 'TENANT_USER' ? { tenantUserId: by.id } : undefined,
      });
      await this.audit.record(tx, {
        tenantId,
        actorUserId: by.type === 'TENANT_USER' ? by.id : null,
        action: 'support_access.revoked',
        entity: 'support_access_grant',
        entityId: g.id,
        after,
        reason,
        metadata: by.type === 'PLATFORM_USER' ? { platformActorId: by.id } : undefined,
      });
      return u;
    });
    return (await this.rows([updated]))[0]!;
  }

  /** Org Admin view (S04-147: visible to the tenant). */
  listForTenantAdmin(auth: AuthContext, page: number, pageSize: number) {
    return this.list(auth.tenantId, page, pageSize);
  }

  revokeByTenantAdmin(auth: AuthContext, grantId: string, reason: string) {
    return this.revoke(auth.tenantId, grantId, reason, { type: 'TENANT_USER', id: auth.userId });
  }

  // ── read-only support views ──
  /** Active grant of the caller for the organization, else 403 (details.reason SUPPORT_ACCESS_REQUIRED). */
  private async requireGrant(tx: Tx, platformUserId: string) {
    const now = new Date();
    const g = await tx.supportAccessGrant.findFirst({
      where: { platformUserId, revokedAt: null, startsAt: { lte: now }, expiresAt: { gt: now } },
      orderBy: { expiresAt: 'desc' },
    });
    if (!g) {
      throw new AppError('FORBIDDEN', 'An active support access grant for this organization is required', {
        reason: 'SUPPORT_ACCESS_REQUIRED',
      });
    }
    return g;
  }

  private async view<T>(
    tenantId: string,
    platformUserId: string,
    what: string,
    fn: (tx: Tx, grant: SupportAccessGrant) => Promise<T>,
  ): Promise<T> {
    await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const grant = await this.requireGrant(tx, platformUserId);
      await tx.supportAccessGrant.update({ where: { id: grant.id }, data: { lastUsedAt: new Date() } });
      await this.platformAudit.record(tx, {
        actorPlatformUserId: platformUserId,
        action: 'platform.support.viewed',
        entity: 'tenant',
        entityId: tenantId,
        tenantId,
        metadata: { view: what, grantId: grant.id },
      });
      await this.audit.record(tx, {
        tenantId,
        action: 'support_access.viewed',
        entity: 'tenant',
        entityId: tenantId,
        metadata: { view: what, grantId: grant.id, platformActorId: platformUserId },
      });
      return fn(tx, grant);
    });
  }

  overview(tenantId: string, platformUserId: string) {
    return this.view(tenantId, platformUserId, 'overview', async (tx, grant) => {
      const tenant = await this.tenant(tenantId);
      const since = new Date(Date.now() - 24 * 3600_000);
      const [byStatus, devices, sessions, ops, rejected] = await Promise.all([
        tx.user.groupBy({ by: ['status'], _count: { _all: true } }),
        tx.device.groupBy({ by: ['platform'], where: { status: 'ACTIVE' }, _count: { _all: true } }),
        tx.session.count({ where: { revokedAt: null, expiresAt: { gt: new Date() } } }),
        tx.processedSyncOperation.count({ where: { createdAt: { gte: since } } }),
        tx.processedSyncOperation.count({ where: { createdAt: { gte: since }, status: { not: 'ACCEPTED' } } }),
      ]);
      return {
        grant: (await this.rows([grant]))[0]!,
        tenant: {
          id: tenant.id,
          code: tenant.code,
          name: tenant.name,
          status: tenant.status,
          timezone: tenant.timezone,
          configVersion: tenant.configVersion,
          entitlementVersion: tenant.entitlementVersion,
        },
        users: {
          total: byStatus.reduce((n, s) => n + s._count._all, 0),
          byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])),
        },
        devices: {
          active: devices.reduce((n, d) => n + d._count._all, 0),
          byPlatform: Object.fromEntries(devices.map((d) => [d.platform, d._count._all])),
        },
        sessions: { active: sessions },
        sync: { operationsLast24h: ops, rejectedLast24h: rejected },
      };
    });
  }

  users(tenantId: string, platformUserId: string, page: number, pageSize: number) {
    return this.view(tenantId, platformUserId, 'users', async (tx) => {
      const [rows, total] = await Promise.all([
        tx.user.findMany({ orderBy: { createdAt: 'asc' }, skip: (page - 1) * pageSize, take: pageSize }),
        tx.user.count(),
      ]);
      return {
        total,
        items: rows.map((u) => ({
          id: u.id,
          employeeCode: u.employeeCode,
          name: u.name,
          mobileMasked: maskMobile(u.mobile),
          status: u.status,
          lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        })),
      };
    });
  }

  auditLogs(tenantId: string, platformUserId: string, page: number, pageSize: number) {
    return this.view(tenantId, platformUserId, 'audit-logs', async (tx) => {
      const [rows, total] = await Promise.all([
        tx.auditLog.findMany({ orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
        tx.auditLog.count(),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          action: r.action,
          entity: r.entity,
          entityId: r.entityId,
          actorUserId: r.actorUserId,
          reason: r.reason,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }
}
