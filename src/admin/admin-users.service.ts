import { Inject, Injectable, Optional } from '@nestjs/common';
import { UserLifecycleHooks } from '../common/lifecycle/user-lifecycle.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import { USER_DEACTIVATED_REASON } from '../common/guards/session-state.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { assertExportSize } from '../common/export/csv.js';
import { scopeName, ScopeService } from '../rbac/scope.service.js';
import type { z } from 'zod';
import type { AdminUserCreateRequest, AdminUserQuery } from '../contracts/quotas.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { Prisma, type User } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { LIMIT_KEYS } from '../saas/entitlements.js';
import { QuotaAlertsService } from '../saas/quota-alerts.service.js';
import { HierarchyService } from '../hierarchy/hierarchy.service.js';
import { dayToDate, todayIn } from '../common/dates.js';
import { RequestContext } from '../common/context/request-context.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { AuthzService, type EffectiveAuthz, GRANTING_ROLE_STATUSES, type TenantRef } from '../rbac/authz.service.js';
import { compareGrants, grantOf, OWN_GRANT, type ScopeGrant, scopesView } from '../rbac/scope.js';
import { keepRoleManagers } from '../rbac/role-managers.js';
import { PERM } from '../rbac/permission-keys.js';
import type { AdminUserDetail, AdminUserRolesRequest, AdminUserUpdateRequest } from '../contracts/quotas.js';
import { roleChangeContext, type RoleChangeSource } from '../people/role-history.js';
import type { Role, Tenant } from '../generated/prisma/client.js';

/** Masks digit runs of a free-text search before it is written to the audit trail (a phone number, review L-8). */
export function maskSearch(search: string | undefined): string | undefined {
  if (!search) return search;
  return search.replace(/\d{4,}/g, (d) => `${'*'.repeat(d.length - 2)}${d.slice(-2)}`);
}

const EXPORT_CHUNK = 1000;

/** `reportsToUserId` is derived from the ORG_REPORTING tree since Phase 5. */
const reportsToReadOnly = () =>
  new AppError('VALIDATION_FAILED', 'The manager comes from the hierarchy tree now', [
    {
      path: 'reportsToUserId',
      message: 'read-only: move the person with POST /admin/hierarchy/users/:id/transfer',
      reason: 'READ_ONLY_FIELD',
    },
  ]);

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
    private readonly scope: ScopeService,
    private readonly hierarchy: HierarchyService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'EXPORT_MAX_ROWS'>,
    @Optional() private readonly customFields?: CustomFieldsService,
    @Optional() private readonly lifecycle?: UserLifecycleHooks,
  ) {}

  /** Phase 6 custom fields of employees (custom_field_schemas target `user`). */
  async userCustomData(tx: Tx, tenantId: string, values: Record<string, unknown> | undefined, existing: unknown) {
    if (values === undefined || !this.customFields) return undefined;
    const cur = (existing && typeof existing === 'object' ? existing : {}) as Record<string, unknown>;
    return (await this.customFields.prepare(tx, tenantId, 'user', values, cur)) as Prisma.InputJsonValue;
  }

  /** 403 SCOPE_ESCALATION: `wanted` (for `key`) covers more than the actor's own scope for that permission (CR-006). */
  private assertScopeWithin(actor: EffectiveAuthz, key: string, wanted: ScopeGrant, message: string) {
    if (compareGrants(wanted, actor.scopes.get(key) ?? OWN_GRANT) > 0) {
      throw new AppError('FORBIDDEN', message, {
        reason: 'SCOPE_ESCALATION',
        dataScope: wanted.scope,
        scopeMaxDepth: wanted.maxDepth,
        scopedPermission: key,
        permission: PERM.roleManage,
      });
    }
  }

  /**
   * Privilege rules for callers WITHOUT role.record.manage (role managers are bounded only by the last-role-manager
   * guard). Every role given must hold only permissions the actor holds (403 FORBIDDEN details.permission) and, per
   * permission, a data scope no broader than the actor's scope for that same permission (403 FORBIDDEN
   * details.reason SCOPE_ESCALATION, H-1 / H3, CR-006).
   */
  private assertGrantable(
    actor: EffectiveAuthz,
    roles: Pick<Role, 'permissionKeys' | 'dataScope' | 'scopeMaxDepth'>[],
  ) {
    if (actor.permissions.has(PERM.roleManage)) return;
    for (const r of roles) {
      const lacking = r.permissionKeys.find((k) => !actor.permissions.has(k));
      if (lacking) {
        throw new AppError('FORBIDDEN', 'You cannot give a role with permissions you do not have', {
          permission: lacking,
        });
      }
      const g = grantOf(r.dataScope, r.scopeMaxDepth);
      for (const k of [...r.permissionKeys].sort()) {
        this.assertScopeWithin(actor, k, g, 'You cannot give a role that sees more than you do');
      }
    }
  }

  /**
   * Target-subset rule (H-2): without role.record.manage you may only change users whose effective permissions are a
   * subset of yours and whose scope, per permission, is not broader than yours (403 FORBIDDEN details.permission /
   * details.reason SCOPE_ESCALATION), and never your own role set (403 details.reason OWN_ROLES).
   */
  private async assertMayManage(
    tx: Tx,
    tenant: TenantRef,
    auth: AuthContext,
    actor: EffectiveAuthz,
    targetUserId: string,
    opts: { roles?: boolean } = {},
  ) {
    if (actor.permissions.has(PERM.roleManage)) return;
    if (targetUserId === auth.userId) {
      if (opts.roles) {
        throw new AppError('FORBIDDEN', 'You cannot change your own roles', {
          reason: 'OWN_ROLES',
          permission: PERM.roleManage,
        });
      }
      return;
    }
    const target = await this.authz.resolve(tx, tenant, targetUserId);
    const keys = [...target.permissions].sort();
    const lacking = keys.find((k) => !actor.permissions.has(k));
    if (lacking) {
      throw new AppError('FORBIDDEN', 'You cannot change a user who has permissions you do not have', {
        permission: lacking,
      });
    }
    for (const k of keys) {
      this.assertScopeWithin(
        actor,
        k,
        target.scopes.get(k) ?? OWN_GRANT,
        'You cannot change a user who sees more than you do',
      );
    }
  }

  private async detailOf(tx: Tx, tenant: TenantRef, user: User, auth: AuthContext): Promise<AdminUserDetail> {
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
      scopesByPermission: scopesView(eff.scopes),
      permissions: [...eff.permissions].sort(),
      locationDisclosureAcceptedAt: user.locationDisclosureAcceptedAt?.toISOString() ?? null,
      reportsToUserId: user.reportsToUserId,
      // The manager's name only when the caller may see the manager (or it is the caller's own manager): no name leak.
      reportsTo:
        user.reportsToUserId &&
        (user.id === auth.userId ||
          (await this.scope.isVisible(tx, this.scope.visible(auth, PERM.employeeView), user.reportsToUserId)))
          ? await tx.user.findUnique({ where: { id: user.reportsToUserId }, select: { id: true, name: true } })
          : null,
      customData: (user.customData && typeof user.customData === 'object' ? user.customData : {}) as Record<
        string,
        unknown
      >,
      version: user.version,
    };
  }

  /** Row lock + scope for the action's permissions (404, CR-006) + optimistic version (409 VERSION_CONFLICT). */
  private async lockedUser(
    tx: Tx,
    auth: AuthContext,
    id: string,
    version: number | undefined,
    permissions: readonly string[],
  ): Promise<User> {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id } });
    if (!user) throw new AppError('NOT_FOUND', 'User not found');
    await this.scope.assertVisible(tx, this.scope.visible(auth, permissions), user.id);
    if (version !== undefined && user.version !== version) {
      throw new AppError('CONFLICT', 'The user was changed by someone else. Reload and try again.', {
        reason: 'VERSION_CONFLICT',
        currentVersion: user.version,
      });
    }
    return user;
  }

  /**
   * PATCH /admin/users/:id — name, e-mail, status (ACTIVE / INACTIVE; INACTIVE needs employee.record.deactivate and
   * revokes the user's sessions; reactivation re-checks the user limit and runs the quota alerts). `reportsToUserId`
   * is derived from the hierarchy since Phase 5 (400 READ_ONLY_FIELD with a pointer). Bumps the user version and, for
   * a status change, authz_version.
   */
  async update(
    auth: AuthContext,
    id: string,
    input: z.infer<typeof AdminUserUpdateRequest>,
    held: ReadonlySet<string>,
  ) {
    // Any status change (deactivate AND reactivate) needs employee.record.deactivate (audit L-1).
    if (input.status !== undefined && !held.has(PERM.employeeDeactivate)) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function', {
        permission: PERM.employeeDeactivate,
      });
    }
    if (input.reportsToUserId !== undefined) throw reportsToReadOnly();
    const tenant = await this.tenantRef(auth.tenantId);
    const out = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      // A status change is a deactivate / reactivate: the target must be in scope for BOTH keys (CR-006).
      const keys = input.status !== undefined ? [PERM.employeeEdit, PERM.employeeDeactivate] : [PERM.employeeEdit];
      const user = await this.lockedUser(tx, auth, id, input.version, keys);
      const actor = await this.authz.resolve(tx, tenant, auth.userId);
      await this.assertMayManage(tx, tenant, auth, actor, user.id);
      if (input.status === 'INACTIVE' && user.id === auth.userId) {
        throw new AppError('CONFLICT', 'You cannot deactivate yourself', { reason: 'SELF_LOCKOUT' });
      }
      // Only INACTIVE ↔ ACTIVE here; EXITED / LOCKED / SUSPENDED have their own flows (audit L-1).
      if (input.status !== undefined && input.status !== user.status && !['ACTIVE', 'INACTIVE'].includes(user.status)) {
        throw new AppError('INVALID_TRANSITION', `A ${user.status} user cannot be set to ${input.status} here`, {
          from: user.status,
          to: input.status,
        });
      }
      const reactivating = input.status === 'ACTIVE' && user.status !== 'ACTIVE';
      if (reactivating) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`user-quota:${auth.tenantId}`}, 0))`;
        const activeUsers = await tx.user.count({ where: { status: 'ACTIVE' } });
        await this.entitlements.assertWithinLimit(tenant, LIMIT_KEYS.maxUsers, activeUsers);
      }
      const customData = await this.userCustomData(tx, auth.tenantId, input.customData, user.customData);
      const write = () =>
        tx.user.update({
          where: { id: user.id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.email !== undefined ? { email: input.email } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(customData !== undefined ? { customData } : {}),
            version: { increment: 1 },
          },
        });
      // Deactivating the last user who can manage roles is refused (409 LAST_ROLE_MANAGER). A reactivated person counts
      // in the hierarchy quotas again (only ACTIVE people count): refused with 409 QUOTA_EXCEEDED when it would break
      // one (security audit M5). INACTIVE people keep their placements (decision 2026-12-15).
      const updated =
        input.status === 'INACTIVE'
          ? await keepRoleManagers(tx, auth.userId, write)
          : reactivating
            ? await this.hierarchy.guardReactivation(tx, auth.tenantId, user.id, write)
            : await write();
      const statusChanged = input.status !== undefined && input.status !== user.status;
      const ref = statusChanged ? await this.authz.bump(tx, auth.tenantId) : tenant;
      if (statusChanged)
        // Phase 7: employee status history (append-only).
        await tx.employeeStatusHistory.create({
          data: {
            tenantId: auth.tenantId,
            userId: user.id,
            fromStatus: user.status,
            toStatus: input.status!,
            effectiveOn: dayToDate(todayIn(tenant.timezone)),
            reason: input.reason,
            actorUserId: auth.userId,
          },
        });
      let revokedSessions = 0;
      if (statusChanged && input.status === 'INACTIVE') {
        // Phase 6: pending approvals of this person are re-routed in the same transaction.
        await this.lifecycle?.emit(tx, { tenantId: auth.tenantId, userId: user.id, change: 'DEACTIVATED' });
        const now = new Date();
        const sessions = await tx.session.findMany({
          where: { userId: user.id, revokedAt: null },
          select: { id: true },
        });
        const ids = sessions.map((x) => x.id);
        if (ids.length) {
          await tx.session.updateMany({
            where: { id: { in: ids } },
            data: { revokedAt: now, revokeReason: USER_DEACTIVATED_REASON },
          });
          await tx.refreshToken.updateMany({
            where: { sessionId: { in: ids }, revokedAt: null },
            data: { revokedAt: now },
          });
        }
        revokedSessions = ids.length;
      }
      const view = (u: User) => ({
        name: u.name,
        email: u.email,
        status: u.status,
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: statusChanged ? `user.${input.status === 'INACTIVE' ? 'deactivated' : 'reactivated'}` : 'user.updated',
        entity: 'user',
        entityId: user.id,
        before: view(user),
        after: view(updated),
        reason: input.reason,
        metadata: { sensitive: statusChanged, revokedSessions },
      });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'user',
        aggregateId: user.id,
        eventType: 'user.updated',
        payload: { userId: user.id, status: updated.status },
      });
      return { detail: await this.detailOf(tx, ref, updated, auth), reactivating };
    });
    // Quota threshold alerts after a reactivation (GAPS: Phase 3 close-out), never fails the update.
    if (out.reactivating) await this.quotaAlerts.check(auth.tenantId);
    return out.detail;
  }

  private async tenantRef(tenantId: string) {
    const t = await this.tenants.findById(tenantId);
    if (!t) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    return t;
  }

  /** GET /admin/users/:id — out of the caller's scope or another tenant → 404. */
  /**
   * Batched names (Phase 7, lookup by id): `{id, name, employeeCode, status}` of the ids the caller may see
   * (employee.record.view scope); unknown / out-of-scope ids are left out.
   */
  async names(auth: AuthContext, ids: string[]) {
    if (!ids.length) return [];
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const visible = this.scope.visible(auth, PERM.employeeView);
      return tx.$queryRaw<{ id: string; name: string; employeeCode: string | null; status: string }[]>`
        SELECT u.id::text AS id, u.full_name AS name, u.employee_code AS "employeeCode", u.status::text AS status FROM users u
         WHERE u.id = ANY(${ids}::uuid[]) AND ${this.scope.sql(visible, Prisma.sql`u.id`)}
         ORDER BY u.full_name`;
    });
  }

  async get(auth: AuthContext, id: string): Promise<AdminUserDetail> {
    const tenant = await this.tenantRef(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id } });
      if (!user) throw new AppError('NOT_FOUND', 'User not found');
      await this.scope.assertVisible(tx, this.scope.visible(auth, PERM.employeeView), user.id);
      return this.detailOf(tx, tenant, user, auth);
    });
  }

  /**
   * PUT /admin/users/:id/roles — replaces the user's roles (≥ 1, granting roles only), optimistic user version,
   * self-lockout protection, no escalation; bumps authz_version + user version and revokes sessions on a channel the
   * user no longer has (count returned). Audited (sensitive) with reason.
   */
  async setRoles(auth: AuthContext, id: string, input: z.infer<typeof AdminUserRolesRequest>) {
    const roleIds = [...new Set(input.roleIds)];
    const tenant = await this.tenantRef(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await this.lockedUser(tx, auth, id, input.version, [PERM.employeeEdit]);
      // SEC2-L3: an exited person's grants ended with the exit (dated history); roles never open a new period
      if (user.status === 'EXITED')
        throw new AppError('INVALID_TRANSITION', 'The roles of an exited person cannot be changed', {
          reason: 'USER_EXITED',
          status: user.status,
        });
      const roles = await tx.role.findMany({ where: { id: { in: roleIds }, deletedAt: null } });
      const issues = roleIds.flatMap((rid, i) => {
        const r = roles.find((x) => x.id === rid);
        if (!r) return [{ path: `roleIds.${i}`, message: 'unknown role' }];
        if (!GRANTING_ROLE_STATUSES.includes(r.status))
          return [{ path: `roleIds.${i}`, message: `role is ${r.status}` }];
        return [];
      });
      if (issues.length) throw new AppError('VALIDATION_FAILED', 'Only active roles can be given', issues);
      // The actor is resolved in THIS transaction (no second pool connection while the user row is locked, M13).
      const actor = await this.authz.resolve(tx, tenant, auth.userId);
      await this.assertMayManage(tx, tenant, auth, actor, user.id, { roles: true });
      this.assertGrantable(actor, roles);
      const before = await this.detailOf(tx, tenant, user, auth);
      await roleChangeContext(tx, { actorUserId: auth.userId, reason: input.reason, source: 'USER_ROLES' });
      const updated = await keepRoleManagers(tx, auth.userId, async () => {
        await tx.userRole.deleteMany({ where: { userId: user.id, roleId: { notIn: roleIds } } });
        await tx.userRole.createMany({
          data: roleIds.map((roleId) => ({ tenantId: auth.tenantId, userId: user.id, roleId })),
          skipDuplicates: true,
        });
        return tx.user.update({ where: { id: user.id }, data: { version: { increment: 1 } } });
      });
      const ref = await this.authz.bump(tx, auth.tenantId);
      const revokedSessions = await this.authz.revokeLostChannelSessions(tx, ref, { userIds: [user.id] }, new Date());
      await this.lifecycle?.emit(tx, { tenantId: auth.tenantId, userId: user.id, change: 'ROLES_CHANGED' });
      const after = await this.detailOf(tx, ref, updated, auth);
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
      // I.8 ROLE_CHANGE (P9-B2): the person hears that their access changed
      if (user.id !== auth.userId)
        await this.outbox.enqueue(tx, {
          tenantId: auth.tenantId,
          aggregateType: 'user',
          aggregateId: user.id,
          eventType: 'notification.requested',
          payload: {
            templateKey: 'user.role_changed',
            recipients: [user.id],
            // simulator re-test: the roles' names, not their keys
            data: { roles: roles.map((r) => r.name).join(', ') || '—' },
          },
        });
      return { ...after, revokedSessions };
    });
  }

  async rows(tx: Tx, users: User[]) {
    const ids = users.map((u) => u.id);
    const [links, levelOf] = await Promise.all([
      tx.userRole.findMany({ where: { userId: { in: ids } } }),
      this.hierarchy.userLevels(tx, ids),
    ]);
    const roles = new Map(
      (
        await tx.role.findMany({ where: { id: { in: [...new Set(links.map((l) => l.roleId))] }, deletedAt: null } })
      ).map((r) => [r.id, r.key]),
    );
    // One pass (no per-user filter / find: O(n), review M15).
    const keysOf = new Map<string, string[]>();
    for (const l of links) {
      const k = roles.get(l.roleId);
      if (!k) continue;
      const list = keysOf.get(l.userId) ?? [];
      list.push(k);
      keysOf.set(l.userId, list);
    }
    return users.map((u) => {
      const lvl = levelOf.get(u.id);
      return {
        id: u.id,
        employeeCode: u.employeeCode,
        name: u.name,
        mobile: u.mobile,
        email: u.email,
        status: u.status,
        roleKeys: (keysOf.get(u.id) ?? []).sort(),
        level: lvl ?? null,
        lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        createdAt: u.createdAt.toISOString(),
      };
    });
  }

  async list(auth: AuthContext, q: z.infer<typeof AdminUserQuery>, opts: { export?: boolean } = {}) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      // Export = view AND export run: only who is in both scopes (CR-006).
      const visible = this.scope.visible(
        auth,
        opts.export ? [PERM.employeeView, PERM.reportExport] : PERM.employeeView,
      );
      // Scope as a SQL subquery (no visible-id list, review M3); pages of ids are then loaded by Prisma.
      const like = q.search ? `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const where = Prisma.sql`WHERE ${this.scope.sql(visible, Prisma.sql`u.id`)}
        ${q.status ? Prisma.sql`AND u.status::text = ${q.status}` : Prisma.empty}
        ${
          q.roleId
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = ${q.roleId}::uuid)`
            : Prisma.empty
        }
        ${
          like
            ? Prisma.sql`AND (u.full_name ILIKE ${like} OR u.employee_code ILIKE ${like} OR u.mobile LIKE ${like})`
            : Prisma.empty
        }`;
      const page = async (limit: number, offset: number) => {
        const ids = (
          await tx.$queryRaw<{ id: string }[]>`
            SELECT u.id::text AS id FROM users u ${where}
            ORDER BY u.created_at ASC, u.id ASC LIMIT ${limit} OFFSET ${offset}`
        ).map((r) => r.id);
        const users = ids.length ? await tx.user.findMany({ where: { id: { in: ids } } }) : [];
        const byId = new Map(users.map((u) => [u.id, u]));
        return ids.map((i) => byId.get(i)).filter((u): u is User => !!u);
      };
      const [{ n: total } = { n: 0 }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM users u ${where}`;
      if (opts.export) {
        assertExportSize(total, this.config.EXPORT_MAX_ROWS);
        const users: User[] = [];
        for (let offset = 0; offset < total; offset += EXPORT_CHUNK) users.push(...(await page(EXPORT_CHUNK, offset)));
        const rows = await this.rows(tx, users);
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'user.exported',
          entity: 'export',
          entityId: 'users',
          reason: 'CSV export of users',
          metadata: {
            rows: rows.length,
            scope: scopeName(visible),
            // one value per part of `scope`
            scopeMaxDepth:
              visible.grants.length === 1 ? visible.grants[0].maxDepth : visible.grants.map((g) => g.maxDepth),
            filters: { search: maskSearch(q.search), status: q.status, roleId: q.roleId },
          },
        });
        return { total, items: rows };
      }
      return { total, items: await this.rows(tx, await page(q.pageSize, (q.page - 1) * q.pageSize)) };
    });
  }

  async create(auth: AuthContext, input: z.infer<typeof AdminUserCreateRequest>) {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    if (input.level !== undefined) {
      throw new AppError('VALIDATION_FAILED', 'Levels come from the hierarchy tree now', [
        {
          path: 'level',
          message: 'removed: send placement { nodeId } or use POST /admin/hierarchy/assignments',
          reason: 'USE_HIERARCHY',
        },
      ]);
    }
    if (input.placement && !(RequestContext.get()?.scopes?.has(PERM.hierarchyAssign) ?? false)) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.hierarchyAssign });
    }
    const placementTenant = input.placement
      ? await this.prisma.client.tenant.findUniqueOrThrow({ where: { id: auth.tenantId } })
      : null;
    let created;
    try {
      created = await this.prisma.withTenant(
        auth.tenantId,
        async (tx) => (await this.createIn(tx, auth, tenant, placementTenant, input)).row,
      );
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'A user with this employee code already exists');
      throw e;
    }
    // Quota threshold alerts (close-out E7) after commit; never fails the creation.
    await this.quotaAlerts.check(auth.tenantId);
    return created;
  }

  /**
   * The user creation of POST /admin/users inside the caller's transaction (also used by POST /admin/employees and the
   * employee import): quota, grantable roles, unique mobile, custom fields, roles, optional placement, audit, outbox.
   */
  async createIn(
    tx: Tx,
    auth: AuthContext,
    tenant: TenantRef,
    placementTenant: Tenant | null,
    input: z.infer<typeof AdminUserCreateRequest>,
    opts: { actor?: EffectiveAuthz; skipAudit?: boolean; roleSource?: RoleChangeSource; reason?: string | null } = {},
  ): Promise<{ user: User; row: Awaited<ReturnType<AdminUsersService['rows']>>[number] }> {
    // Serialize user creation per organization so two parallel requests cannot both take the last seat.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`user-quota:${auth.tenantId}`}, 0))`;
    const activeUsers = await tx.user.count({ where: { status: 'ACTIVE' } });
    await this.entitlements.assertWithinLimit(tenant, LIMIT_KEYS.maxUsers, activeUsers);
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
    this.assertGrantable(opts.actor ?? (await this.authz.resolve(tx, tenant, auth.userId)), roles);
    const clash = await tx.user.findFirst({
      where: { mobile: input.mobile, status: { not: 'EXITED' } },
      select: { id: true },
    });
    if (clash) throw new AppError('DUPLICATE', 'A user with this mobile number already exists');
    const customData = await this.userCustomData(tx, auth.tenantId, input.customData, {});
    const user = await tx.user.create({
      data: {
        tenantId: auth.tenantId,
        employeeCode: input.employeeCode,
        name: input.name,
        mobile: input.mobile,
        email: input.email ?? null,
        ...(customData !== undefined ? { customData } : {}),
      },
    });
    // P7-B1: the grants open dated periods (role_assignment_history trigger) with this actor / reason / source
    await roleChangeContext(tx, {
      actorUserId: auth.userId,
      reason: opts.reason ?? `Created (${input.employeeCode})`,
      source: opts.roleSource ?? 'USER_CREATE',
    });
    await tx.userRole.createMany({
      data: roles.map((r) => ({ tenantId: auth.tenantId, userId: user.id, roleId: r.id })),
    });
    if (input.placement && placementTenant) {
      await this.hierarchy.assignIn(
        { tx, auth, tenant: placementTenant, today: todayIn(placementTenant.timezone) },
        {
          nodeId: input.placement.nodeId,
          userId: user.id,
          roleId: input.placement.roleId ?? null,
          isPrimary: true,
          effectiveFrom: input.placement.effectiveFrom,
          reason: `Placed when created (${input.employeeCode})`,
        },
        { newUser: true },
      );
    }
    const [row] = await this.rows(tx, [user]);
    if (!opts.skipAudit)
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
    return { user, row: row! };
  }
}
