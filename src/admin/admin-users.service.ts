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
import { AuthzService, GRANTING_ROLE_STATUSES } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import type { AdminUserDetail, AdminUserRolesRequest } from '../contracts/quotas.js';
import type { Role } from '../generated/prisma/client.js';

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
    private readonly authz: AuthzService,
  ) {}

  /** The actor's effective authorization (fresh from the database; never from the token). */
  private async actorAuthz(auth: AuthContext) {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    return this.prisma.withTenant(auth.tenantId, (tx) => this.authz.resolve(tx, tenant, auth.userId));
  }

  /**
   * No privilege escalation: an actor without role.record.manage may only give roles whose permissions they hold
   * themselves (403 FORBIDDEN details.permission = first key they lack).
   */
  private async assertNoEscalation(auth: AuthContext, roles: Pick<Role, 'permissionKeys'>[]) {
    const mine = await this.actorAuthz(auth);
    if (mine.permissions.has(PERM.roleManage)) return;
    for (const r of roles) {
      const lacking = r.permissionKeys.find((k) => !mine.permissions.has(k));
      if (lacking) {
        throw new AppError('FORBIDDEN', 'You cannot give a role with permissions you do not have', {
          permission: lacking,
        });
      }
    }
  }

  private async detailOf(
    tx: Tx,
    tenant: { id: string; authzVersion: number; entitlementVersion: number },
    user: User,
  ): Promise<AdminUserDetail> {
    const [row] = await this.rows(tx, [user]);
    const links = await tx.userRole.findMany({ where: { userId: user.id }, select: { roleId: true } });
    const roles = await tx.role.findMany({
      where: { id: { in: links.map((l) => l.roleId) }, deletedAt: null },
      orderBy: { key: 'asc' },
    });
    const eff = await this.authz.resolve(tx, tenant, user.id);
    return {
      ...row!,
      roles: roles.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        status: r.status,
        confirmedChannel: (r.confirmedChannel ?? null) as 'WEB' | 'MOBILE' | 'BOTH' | null,
      })),
      channels: eff.channels,
      dataScope: eff.dataScope,
      permissions: [...eff.permissions].sort(),
      locationDisclosureAcceptedAt: user.locationDisclosureAcceptedAt?.toISOString() ?? null,
      version: user.version,
    };
  }

  private async tenantRef(tenantId: string) {
    const t = await this.tenants.findById(tenantId);
    if (!t) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    return t;
  }

  /** GET /admin/users/:id — out of the caller's scope or another tenant → 404. */
  async get(auth: AuthContext, id: string): Promise<AdminUserDetail> {
    const tenant = await this.tenantRef(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id } });
      if (!user) throw new AppError('NOT_FOUND', 'User not found');
      return this.detailOf(tx, tenant, user);
    });
  }

  /**
   * PUT /admin/users/:id/roles — replaces the user's roles (≥ 1, granting roles only), optimistic user version,
   * self-lockout protection, no escalation; bumps authz_version + user version and revokes sessions on a channel the
   * user no longer has (count returned). Audited (sensitive) with reason.
   */
  async setRoles(auth: AuthContext, id: string, input: z.infer<typeof AdminUserRolesRequest>) {
    const roleIds = [...new Set(input.roleIds)];
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id } });
      if (!user) throw new AppError('NOT_FOUND', 'User not found');
      if (user.version !== input.version) {
        throw new AppError('CONFLICT', 'The user was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: user.version,
        });
      }
      const roles = await tx.role.findMany({ where: { id: { in: roleIds }, deletedAt: null } });
      const issues = roleIds.flatMap((rid, i) => {
        const r = roles.find((x) => x.id === rid);
        if (!r) return [{ path: `roleIds.${i}`, message: 'unknown role' }];
        if (!GRANTING_ROLE_STATUSES.includes(r.status))
          return [{ path: `roleIds.${i}`, message: `role is ${r.status}` }];
        return [];
      });
      if (issues.length) throw new AppError('VALIDATION_FAILED', 'Only active roles can be given', issues);
      await this.assertNoEscalation(auth, roles);
      const tenantBefore = await this.tenantRef(auth.tenantId);
      const before = await this.detailOf(tx, tenantBefore, user);
      if (user.id === auth.userId && before.permissions.includes(PERM.roleManage)) {
        const keeps = roles.some(
          (r) => GRANTING_ROLE_STATUSES.includes(r.status) && r.permissionKeys.includes(PERM.roleManage),
        );
        if (!keeps) {
          throw new AppError('CONFLICT', 'You cannot remove your own last role that manages roles', {
            reason: 'SELF_LOCKOUT',
          });
        }
      }
      await tx.userRole.deleteMany({ where: { userId: user.id, roleId: { notIn: roleIds } } });
      await tx.userRole.createMany({
        data: roleIds.map((roleId) => ({ tenantId: auth.tenantId, userId: user.id, roleId })),
        skipDuplicates: true,
      });
      const updated = await tx.user.update({ where: { id: user.id }, data: { version: { increment: 1 } } });
      const tenant = await this.authz.bump(tx, auth.tenantId);
      const revokedSessions = await this.authz.revokeLostChannelSessions(tx, tenant, [user.id], new Date());
      const after = await this.detailOf(tx, tenant, updated);
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'user.roles_changed',
        entity: 'user',
        entityId: user.id,
        before: { roleKeys: before.roleKeys, channels: before.channels, dataScope: before.dataScope },
        after: { roleKeys: after.roleKeys, channels: after.channels, dataScope: after.dataScope },
        reason: input.reason,
        metadata: { sensitive: true, revokedSessions },
      });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'user',
        aggregateId: user.id,
        eventType: 'user.roles_changed',
        payload: { userId: user.id, roleKeys: after.roleKeys, revokedSessions },
      });
      return { ...after, revokedSessions };
    });
  }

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
        // Phase 4 §4: only roles that grant (ACTIVE / RECONFIRMATION_REQUIRED) can be given to a user.
        const roles = await tx.role.findMany({
          where: { key: { in: input.roleKeys }, deletedAt: null, status: { in: [...GRANTING_ROLE_STATUSES] } },
        });
        const missing = input.roleKeys.filter((k) => !roles.some((r) => r.key === k));
        if (missing.length) {
          throw new AppError('VALIDATION_FAILED', 'Unknown or inactive role', [
            { path: 'roleKeys', message: missing.join(', ') },
          ]);
        }
        await this.assertNoEscalation(auth, roles);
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
