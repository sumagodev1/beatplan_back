import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { TenantAuditQuery, TenantUserQuery } from '../contracts/platform-admin.js';
import type { PageQuery } from '../contracts/common.js';
import { AppError } from '../common/errors/app-error.js';
import { maskMobile } from '../common/logging/logger.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { treeLevelSource } from '../saas/usage.js';

/** `a***@example.com` — first character of the local part, then the domain. */
export function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/**
 * Super Admin organization detail views (close-out E5, P3-B4): users (always masked), devices, the organization's
 * audit trail and a hierarchy summary. SUPER_ADMIN / PLATFORM_VIEWER only (PlatformTenantRead). Each read runs in the
 * organization's RLS transaction and is recorded as a platform view (`platform.tenant.viewed`).
 */
@Injectable()
export class PlatformTenantViewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly platformAudit: PlatformAuditService,
  ) {}

  private async view<T>(tenantId: string, viewerId: string, what: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const t = await this.prisma.client.tenant.findUnique({ where: { id: tenantId }, select: { id: true } });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    return this.prisma.withTenant(tenantId, async (tx) => {
      const out = await fn(tx);
      await this.platformAudit.record(tx, {
        actorPlatformUserId: viewerId,
        action: 'platform.tenant.viewed',
        entity: 'tenant',
        entityId: tenantId,
        tenantId,
        metadata: { view: what },
      });
      return out;
    });
  }

  private async roleKeys(tx: Tx, userIds: string[]) {
    const links = userIds.length ? await tx.userRole.findMany({ where: { userId: { in: userIds } } }) : [];
    const roles = new Map(
      (
        await tx.role.findMany({
          where: { id: { in: [...new Set(links.map((l) => l.roleId))] }, deletedAt: null },
          select: { id: true, key: true },
        })
      ).map((r) => [r.id, r.key]),
    );
    const byUser = new Map<string, string[]>();
    for (const l of links) {
      const k = roles.get(l.roleId);
      if (k) byUser.set(l.userId, [...(byUser.get(l.userId) ?? []), k].sort());
    }
    return byUser;
  }

  users(tenantId: string, viewerId: string, q: z.infer<typeof TenantUserQuery>) {
    return this.view(tenantId, viewerId, 'users', async (tx) => {
      const where: Prisma.UserWhereInput = q.q
        ? {
            OR: [
              { name: { contains: q.q, mode: 'insensitive' } },
              { employeeCode: { contains: q.q, mode: 'insensitive' } },
            ],
          }
        : {};
      const [rows, total] = await Promise.all([
        tx.user.findMany({
          where,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.user.count({ where }),
      ]);
      const roles = await this.roleKeys(
        tx,
        rows.map((u) => u.id),
      );
      return {
        total,
        items: rows.map((u) => ({
          id: u.id,
          employeeCode: u.employeeCode,
          name: u.name,
          roles: roles.get(u.id) ?? [],
          status: u.status,
          mobileMasked: maskMobile(u.mobile),
          emailMasked: maskEmail(u.email),
          lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        })),
      };
    });
  }

  devices(tenantId: string, viewerId: string, q: z.infer<typeof PageQuery>) {
    return this.view(tenantId, viewerId, 'devices', async (tx) => {
      const [rows, total] = await Promise.all([
        tx.device.findMany({
          orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.device.count(),
      ]);
      const users = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: [...new Set(rows.map((d) => d.userId))] } },
            select: { id: true, name: true },
          })
        ).map((u) => [u.id, u.name]),
      );
      return {
        total,
        items: rows.map((d) => ({
          id: d.id,
          userName: users.get(d.userId) ?? null,
          platform: d.platform,
          appBuild: d.appBuild,
          status: d.status,
          lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
        })),
      };
    });
  }

  audit(tenantId: string, viewerId: string, q: z.infer<typeof TenantAuditQuery>) {
    return this.view(tenantId, viewerId, 'audit', async (tx) => {
      const where: Prisma.AuditLogWhereInput = q.action ? { action: { startsWith: q.action } } : {};
      const [rows, total] = await Promise.all([
        tx.auditLog.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.auditLog.count({ where }),
      ]);
      const actors = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))] } },
            select: { id: true, name: true },
          })
        ).map((u) => [u.id, u.name]),
      );
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          action: r.action,
          entity: r.entity,
          entityId: r.entityId,
          actorUserId: r.actorUserId,
          actorName: r.actorUserId ? (actors.get(r.actorUserId) ?? null) : null,
          channel: r.channel,
          reason: r.reason,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }

  /**
   * Users per (tree, level position) from the Phase 5 trees: every live level (name = its English label, else the
   * quota's level name) plus quota rows without a level.
   */
  hierarchySummary(tenantId: string, viewerId: string) {
    return this.view(tenantId, viewerId, 'hierarchy-summary', async (tx) => {
      const [counts, quotas, levels] = await Promise.all([
        treeLevelSource.usersPerLevel(tx),
        tx.tenantHierarchyQuota.findMany({ select: { treeKey: true, levelOrder: true, levelName: true } }),
        tx.hierarchyLevel.findMany({
          where: { removedAt: null },
          orderBy: [{ treeKey: 'asc' }, { levelOrder: 'asc' }],
          select: { treeKey: true, labels: true },
        }),
      ]);
      const keys = new Map<string, { treeKey: string; levelOrder: number; levelName: string | null }>();
      const position = new Map<string, number>();
      for (const l of levels) {
        const n = (position.get(l.treeKey) ?? 0) + 1;
        position.set(l.treeKey, n);
        const en = (l.labels as Record<string, unknown> | null)?.en;
        keys.set(`${l.treeKey}:${n}`, {
          treeKey: l.treeKey,
          levelOrder: n,
          levelName: typeof en === 'string' ? en : null,
        });
      }
      for (const q of quotas) {
        const k = `${q.treeKey}:${q.levelOrder}`;
        const cur = keys.get(k);
        if (!cur) keys.set(k, q);
        else if (!cur.levelName) cur.levelName = q.levelName;
      }
      return [...keys.entries()]
        .map(([k, v]) => ({ ...v, users: counts.get(k) ?? 0 }))
        .sort((a, b) => a.treeKey.localeCompare(b.treeKey) || a.levelOrder - b.levelOrder);
    });
  }
}
