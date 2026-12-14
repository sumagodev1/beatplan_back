import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { AdminUserCreateRequest, AdminUserQuery } from '../contracts/quotas.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { LIMIT_KEYS } from '../saas/entitlements.js';
import { QuotaAlertsService } from '../saas/quota-alerts.service.js';
import { interimLevelSource } from '../saas/usage.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';

/**
 * Minimal Org Admin user creation with the Phase 3 quota checks (the full user module — invitations, edit,
 * deactivate, node assignment — is Phase 4/5). Checks, in one transaction serialized per organization:
 * plan user limit (max_users → 409 USER_LIMIT_EXCEEDED), level within the hierarchy depth (409
 * HIERARCHY_LIMIT_EXCEEDED) and the level's user quota (409 QUOTA_EXCEEDED).
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenants: TenantDirectoryService,
    private readonly entitlements: EntitlementService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly quotaAlerts: QuotaAlertsService,
  ) {}

  private async rows(tx: Tx, users: User[]) {
    const ids = users.map((u) => u.id);
    const [links, levels] = await Promise.all([
      tx.userRole.findMany({ where: { userId: { in: ids } } }),
      tx.interimUserLevel.findMany({ where: { userId: { in: ids } }, orderBy: { treeKey: 'asc' } }),
    ]);
    const roles = new Map(
      (
        await tx.role.findMany({ where: { id: { in: [...new Set(links.map((l) => l.roleId))] }, deletedAt: null } })
      ).map((r) => [r.id, r.key]),
    );
    return users.map((u) => {
      const lvl = levels.find((l) => l.userId === u.id);
      return {
        id: u.id,
        employeeCode: u.employeeCode,
        name: u.name,
        mobile: u.mobile,
        email: u.email,
        status: u.status,
        roleKeys: links
          .filter((l) => l.userId === u.id)
          .map((l) => roles.get(l.roleId) ?? '')
          .filter(Boolean)
          .sort(),
        level: lvl ? { treeKey: lvl.treeKey, levelOrder: lvl.levelOrder } : null,
        lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        createdAt: u.createdAt.toISOString(),
      };
    });
  }

  async list(auth: AuthContext, q: z.infer<typeof AdminUserQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const where: Prisma.UserWhereInput = {
        ...(q.status ? { status: q.status } : {}),
        ...(q.search
          ? {
              OR: [
                { name: { contains: q.search, mode: 'insensitive' } },
                { employeeCode: { contains: q.search, mode: 'insensitive' } },
                { mobile: { contains: q.search } },
              ],
            }
          : {}),
      };
      const [users, total] = await Promise.all([
        tx.user.findMany({ where, orderBy: { createdAt: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
        tx.user.count({ where }),
      ]);
      return { total, items: await this.rows(tx, users) };
    });
  }

  async create(auth: AuthContext, input: z.infer<typeof AdminUserCreateRequest>) {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    if (input.level && input.level.levelOrder > tenant.maxHierarchyLevels) {
      throw new AppError('HIERARCHY_LIMIT_EXCEEDED', 'This level is deeper than the hierarchy depth of your plan', {
        levelOrder: input.level.levelOrder,
        limit: tenant.maxHierarchyLevels,
        upgradeHint: true,
      });
    }
    let created;
    try {
      created = await this.prisma.withTenant(auth.tenantId, async (tx) => {
        // Serialize user creation per organization so two parallel requests cannot both take the last seat.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`user-quota:${auth.tenantId}`}, 0))`;
        const activeUsers = await tx.user.count({ where: { status: 'ACTIVE' } });
        await this.entitlements.assertWithinLimit(tenant, LIMIT_KEYS.maxUsers, activeUsers);
        if (input.level) {
          const quota = await tx.tenantHierarchyQuota.findFirst({
            where: { treeKey: input.level.treeKey, levelOrder: input.level.levelOrder },
          });
          if (quota?.maxUsersInLevel != null) {
            const used = await interimLevelSource.usersAtLevel(tx, input.level.treeKey, input.level.levelOrder);
            if (used >= quota.maxUsersInLevel) {
              throw new AppError('QUOTA_EXCEEDED', 'The user quota of this level has been reached', {
                treeKey: input.level.treeKey,
                levelOrder: input.level.levelOrder,
                limit: quota.maxUsersInLevel,
                used,
                upgradeHint: true,
              });
            }
          }
        }
        const roles = await tx.role.findMany({ where: { key: { in: input.roleKeys }, deletedAt: null } });
        const missing = input.roleKeys.filter((k) => !roles.some((r) => r.key === k));
        if (missing.length) {
          throw new AppError('VALIDATION_FAILED', 'Unknown role', [{ path: 'roleKeys', message: missing.join(', ') }]);
        }
        const clash = await tx.user.findFirst({
          where: { mobile: input.mobile, status: { not: 'EXITED' } },
          select: { id: true },
        });
        if (clash) throw new AppError('DUPLICATE', 'A user with this mobile number already exists');
        const user = await tx.user.create({
          data: {
            tenantId: auth.tenantId,
            employeeCode: input.employeeCode,
            name: input.name,
            mobile: input.mobile,
            email: input.email ?? null,
          },
        });
        await tx.userRole.createMany({
          data: roles.map((r) => ({ tenantId: auth.tenantId, userId: user.id, roleId: r.id })),
        });
        if (input.level) {
          await tx.interimUserLevel.create({
            data: {
              tenantId: auth.tenantId,
              userId: user.id,
              treeKey: input.level.treeKey,
              levelOrder: input.level.levelOrder,
            },
          });
        }
        const [row] = await this.rows(tx, [user]);
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'user.created',
          entity: 'user',
          entityId: user.id,
          after: row,
        });
        await this.outbox.enqueue(tx, {
          tenantId: auth.tenantId,
          aggregateType: 'user',
          aggregateId: user.id,
          eventType: 'user.created',
          payload: { userId: user.id, roleKeys: row!.roleKeys },
        });
        return row!;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'A user with this employee code already exists');
      throw e;
    }
    // Quota threshold alerts (close-out E7) after commit; never fails the creation.
    await this.quotaAlerts.check(auth.tenantId);
    return created;
  }
}
