import { Injectable, Optional } from '@nestjs/common';
import { UserLifecycleHooks } from '../common/lifecycle/user-lifecycle.js';
import type { z } from 'zod';
import type {
  AdminRoleDetail,
  AdminRoleRow,
  RoleCloneRequest,
  RoleConfirmChannelRequest,
  RoleCreateRequest,
  RoleDeactivateRequest,
  RoleFromTemplateRequest,
  RoleUpdateRequest,
} from '../contracts/admin.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { DataScope, type Role, type RoleStatus } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { tenantLocale } from '../tenants/tenant-locale.js';
import { AuthzService, GRANTING_ROLE_STATUSES } from './authz.service.js';
import { grantOf } from './scope.js';
import { countPaths } from './role-policy.reader.js';
import {
  calculateChannel,
  type Catalogue,
  isTenantPermission,
  PermissionCatalogueService,
  unavailableReason,
} from './catalogue.service.js';
import { grantedChannel, loginChannelsOf, type RoleChannel } from './channel.js';
import { PermissionsService } from './permissions.service.js';
import { RolePolicyReader } from './role-policy.reader.js';
import { keepRoleManagers } from './role-managers.js';
import type { RevokeTarget } from './revocation.js';
import { roleChangeContext } from '../people/role-history.js';

type Ctx = { cat: Catalogue; modules: ReadonlySet<string> };

const TENANT_SCOPES = new Set<string>(Object.values(DataScope));
const granting = (s: RoleStatus) => GRANTING_ROLE_STATUSES.includes(s);

/**
 * Can a holder of this role have lost a login channel through the change `before → after`? (H2: renames, description
 * or scope edits and channel-widening changes skip the revocation pass entirely.)
 */
export function mayLoseChannel(
  before: Pick<Role, 'status' | 'confirmedChannel' | 'calculatedChannel'>,
  after: Pick<Role, 'status' | 'confirmedChannel' | 'calculatedChannel'>,
): boolean {
  if (!granting(before.status)) return false;
  if (!granting(after.status)) return true;
  const b = loginChannelsOf(grantedChannel(before.confirmedChannel, before.calculatedChannel as RoleChannel));
  const a = loginChannelsOf(grantedChannel(after.confirmedChannel, after.calculatedChannel as RoleChannel));
  return b.some((c) => !a.includes(c));
}

/** Audit / history snapshot of a role (what changed is visible in before / after). */
function roleView(r: Role) {
  return {
    key: r.key,
    name: r.name,
    description: r.description,
    status: r.status,
    dataScope: r.dataScope,
    scopeMaxDepth: r.scopeMaxDepth,
    permissionKeys: [...r.permissionKeys].sort(),
    calculatedChannel: r.calculatedChannel,
    confirmedChannel: r.confirmedChannel,
    policyPriority: r.policyPriority,
    version: r.version,
  };
}

export function roleRow(r: Role, userCount: number, overrideCount = 0): AdminRoleRow {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    status: r.status,
    dataScope: r.dataScope,
    scopeMaxDepth: r.scopeMaxDepth ?? null,
    calculatedChannel: r.calculatedChannel as AdminRoleRow['calculatedChannel'],
    confirmedChannel: (r.confirmedChannel ?? null) as AdminRoleRow['confirmedChannel'],
    channel: (r.confirmedChannel ?? 'NONE') as AdminRoleRow['channel'],
    confirmedAt: r.confirmedAt?.toISOString() ?? null,
    confirmedBy: r.confirmedBy ?? null,
    isSystem: r.isSystem,
    templateKey: r.templateKey,
    policyPriority: r.policyPriority,
    permissionCount: r.permissionKeys.length,
    userCount,
    overrideCount,
    version: r.version,
    updatedAt: r.updatedAt.toISOString(),
  };
}

/**
 * Roles of the organization (PHASE4_CONTRACT §3). The lifecycle is a state machine whose allowed transitions are data
 * (role_status_transitions); the channel is calculated from the permissions (F.6) and confirmed by the Org Admin.
 * Every write: optimistic version, row lock, role_versions + sensitive audit with reason, outbox, authz_version +
 * config_version bump, and revocation of sessions on a channel a holder no longer has.
 */
@Injectable()
export class RolesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogue: PermissionCatalogueService,
    private readonly permissions: PermissionsService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly config: TenantConfigService,
    private readonly policies: RolePolicyReader,
    @Optional() private readonly lifecycle?: UserLifecycleHooks,
  ) {}

  private async ctx(tenantId: string): Promise<Ctx> {
    const [cat, modules] = await Promise.all([this.catalogue.load(tenantId), this.permissions.modules(tenantId)]);
    return { cat, modules };
  }

  private async userCounts(tx: Tx, roleIds: string[]): Promise<Map<string, number>> {
    if (!roleIds.length) return new Map();
    const rows = await tx.userRole.groupBy({ by: ['roleId'], where: { roleId: { in: roleIds } }, _count: true });
    return new Map(rows.map((r) => [r.roleId, r._count]));
  }

  private async detail(tx: Tx, r: Role): Promise<AdminRoleDetail> {
    const counts = await this.userCounts(tx, [r.id]);
    const policyOverrides = await this.policies.roleOverride(tx, r.id);
    return {
      ...roleRow(r, counts.get(r.id) ?? 0, countPaths(policyOverrides)),
      permissionKeys: [...r.permissionKeys].sort(),
      policyOverrides,
    };
  }

  // ───────────────────────────── Reads ─────────────────────────────

  list(auth: AuthContext): Promise<AdminRoleRow[]> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const roles = await tx.role.findMany({ where: { deletedAt: null }, orderBy: [{ name: 'asc' }, { key: 'asc' }] });
      const ids = roles.map((r) => r.id);
      const [counts, overrides] = await Promise.all([this.userCounts(tx, ids), this.policies.overrideCounts(tx, ids)]);
      return roles.map((r) => roleRow(r, counts.get(r.id) ?? 0, overrides.get(r.id) ?? 0));
    });
  }

  get(auth: AuthContext, id: string): Promise<AdminRoleDetail> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => this.detail(tx, await this.find(tx, id)));
  }

  async history(auth: AuthContext, id: string, page: number, pageSize: number) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.find(tx, id);
      const where = { roleId: id };
      const [total, rows] = await Promise.all([
        tx.roleVersion.count({ where }),
        tx.roleVersion.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { version: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);
      const actorIds = [...new Set(rows.map((v) => v.actorUserId).filter((x): x is string => !!x))];
      const names = new Map(
        (actorIds.length
          ? await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
          : []
        ).map((u) => [u.id, u.name]),
      );
      return {
        total,
        items: rows.map((v) => ({
          id: v.id,
          version: v.version,
          action: v.action,
          snapshot: (v.snapshot ?? {}) as Record<string, unknown>,
          actorUserId: v.actorUserId,
          actorName: v.actorUserId ? (names.get(v.actorUserId) ?? null) : null,
          reason: v.reason,
          createdAt: v.createdAt.toISOString(),
        })),
      };
    });
  }

  /** Tenant role templates (platform-only Super Admin / Partner templates are not listed here). */
  async templates(auth: AuthContext) {
    const { cat, modules } = await this.ctx(auth.tenantId);
    const rows = await this.prisma.client.roleTemplate.findMany({
      where: { isActive: true, platformOnly: false },
      orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
    });
    return rows.map((t) => ({
      key: t.key,
      labels: (t.labels ?? {}) as Record<string, string>,
      descriptionLabels: (t.descriptionLabels ?? {}) as Record<string, string>,
      dataScope: t.dataScope,
      scopeMaxDepth: t.scopeMaxDepth ?? null,
      permissionKeys: [...t.permissionKeys],
      calculatedChannel: calculateChannel(cat, t.permissionKeys, modules),
    }));
  }

  async matrix(auth: AuthContext) {
    const cat = await this.catalogue.load(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const roles = await tx.role.findMany({ where: { deletedAt: null }, orderBy: [{ name: 'asc' }, { key: 'asc' }] });
      return {
        permissions: cat.entries.filter(isTenantPermission).map((e) => e.key),
        roles: roles.map((r) => ({
          id: r.id,
          key: r.key,
          name: r.name,
          status: r.status,
          permissionKeys: [...r.permissionKeys].sort(),
        })),
      };
    });
  }

  // ───────────────────────────── Helpers ─────────────────────────────

  private async find(tx: Tx, id: string): Promise<Role> {
    const r = await tx.role.findFirst({ where: { id, deletedAt: null } });
    if (!r) throw new AppError('NOT_FOUND', 'Role not found');
    return r;
  }

  /** Row lock (concurrent edits serialize) + optimistic version check → 409 CONFLICT VERSION_CONFLICT. */
  private async lock(tx: Tx, id: string, version: number): Promise<Role> {
    await tx.$queryRaw`SELECT id FROM roles WHERE id = ${id}::uuid FOR UPDATE`;
    const r = await this.find(tx, id);
    if (r.version !== version) {
      throw new AppError('CONFLICT', 'The role was changed by someone else. Reload and try again.', {
        reason: 'VERSION_CONFLICT',
        currentVersion: r.version,
      });
    }
    return r;
  }

  /** Keys must exist, be active, tenant-assignable (never PLATFORM) and selectable (module enabled) → 400 with path. */
  private validateKeys(keys: string[], { cat, modules }: Ctx, path = 'permissionKeys'): string[] {
    const issues: { path: string; message: string }[] = [];
    keys.forEach((k, i) => {
      const e = cat.byKey.get(k);
      if (!isTenantPermission(e)) issues.push({ path: `${path}.${i}`, message: `unknown or not assignable: ${k}` });
      else if (unavailableReason(e, modules))
        issues.push({ path: `${path}.${i}`, message: `MODULE_NOT_ENABLED: ${k}` });
    });
    if (issues.length) throw new AppError('VALIDATION_FAILED', 'Invalid permissions', issues);
    return [...new Set(keys)].sort();
  }

  /** scopeMaxDepth only on a subtree scope (CR-002) → else 400 VALIDATION_FAILED path scopeMaxDepth. */
  private scopeDepth(dataScope: DataScope, depth: number | null | undefined): number | null {
    if (depth == null) return null;
    if (grantOf(dataScope, depth).maxDepth === null) {
      throw new AppError('VALIDATION_FAILED', 'A depth limit needs a subtree data scope', [
        { path: 'scopeMaxDepth', message: 'only for REPORTING_SUBTREE / TERRITORY_SUBTREE' },
      ]);
    }
    return depth;
  }

  /**
   * The state change must be a row of role_status_transitions (data) → else 409 INVALID_TRANSITION. Same-state edits
   * are rows too (review L3), never an implicit skip.
   */
  private async assertTransition(tx: Tx, from: RoleStatus, to: RoleStatus, action: string): Promise<void> {
    const row = await tx.roleStatusTransition.findUnique({
      where: { fromStatus_toStatus_action: { fromStatus: from, toStatus: to, action } },
    });
    if (!row)
      throw new AppError('INVALID_TRANSITION', `A ${from} role cannot ${action.replace('_', ' ')}`, {
        from,
        to,
        action,
      });
  }

  private holderCount(tx: Tx, roleId: string): Promise<number> {
    return tx.userRole.count({ where: { roleId } });
  }

  /**
   * History + audit + outbox + authz / config version bumps + lost-channel session revocation (batched, and skipped
   * when no holder can have lost a channel); returns the role detail. The tenant authz_version bump alone drops every
   * cached authorization of the organization, so holders' rows are not touched (H2).
   */
  private async commit(
    tx: Tx,
    auth: AuthContext,
    action: string,
    before: Role | null,
    role: Role,
    reason: string,
    revoke: RevokeTarget | null,
    metadata: Record<string, unknown> = {},
  ) {
    const after = roleView(role);
    await tx.roleVersion.create({
      data: {
        tenantId: auth.tenantId,
        roleId: role.id,
        version: role.version,
        action,
        snapshot: after,
        actorUserId: auth.userId,
        reason,
      },
    });
    const tenant = await this.authz.bump(tx, auth.tenantId);
    await this.config.bump(tx, auth.tenantId, {
      changeType: 'roles',
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
    const revokedSessions =
      revoke && (!before || mayLoseChannel(before, role))
        ? await this.authz.revokeLostChannelSessions(tx, tenant, revoke, new Date())
        : 0;
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: `role.${action}`,
      entity: 'role',
      entityId: role.id,
      before: before ? roleView(before) : null,
      after,
      reason,
      metadata: { sensitive: true, revokedSessions, ...metadata },
    });
    await this.outbox.enqueue(tx, {
      tenantId: auth.tenantId,
      aggregateType: 'role',
      aggregateId: role.id,
      eventType: `role.${action}`,
      payload: { roleId: role.id, key: role.key, status: role.status, revokedSessions },
    });
    return { ...(await this.detail(tx, role)), revokedSessions };
  }

  private async insert(
    auth: AuthContext,
    data: {
      key: string;
      name: string;
      description?: string | null;
      dataScope: DataScope;
      scopeMaxDepth?: number | null;
      permissionKeys: string[];
      policyPriority?: number;
      templateKey?: string | null;
    },
    calc: RoleChannel,
    reason: string,
    action: string,
    metadata: Record<string, unknown> = {},
  ) {
    try {
      return await this.prisma.withTenant(auth.tenantId, async (tx) => {
        const role = await tx.role.create({
          data: {
            tenantId: auth.tenantId,
            key: data.key,
            name: data.name,
            description: data.description ?? null,
            dataScope: data.dataScope,
            scopeMaxDepth: this.scopeDepth(data.dataScope, data.scopeMaxDepth),
            permissionKeys: data.permissionKeys,
            policyPriority: data.policyPriority ?? 0,
            templateKey: data.templateKey ?? null,
            calculatedChannel: calc,
            status: calc === 'NONE' ? 'DRAFT' : 'PENDING_CHANNEL_CONFIRMATION',
          },
        });
        return this.commit(tx, auth, action, null, role, reason, null, metadata);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'A role with this key already exists');
      throw e;
    }
  }

  // ───────────────────────────── Writes ─────────────────────────────

  async create(auth: AuthContext, input: z.infer<typeof RoleCreateRequest>) {
    const ctx = await this.ctx(auth.tenantId);
    const keys = this.validateKeys(input.permissionKeys, ctx);
    return this.insert(
      auth,
      { ...input, permissionKeys: keys },
      calculateChannel(ctx.cat, keys, ctx.modules),
      input.reason,
      'created',
    );
  }

  async fromTemplate(auth: AuthContext, input: z.infer<typeof RoleFromTemplateRequest>) {
    const ctx = await this.ctx(auth.tenantId);
    const tenant = await this.prisma.client.tenant.findUnique({
      where: { id: auth.tenantId },
      select: { policyDefaults: true },
    });
    const t = await this.prisma.client.roleTemplate.findUnique({ where: { key: input.templateKey } });
    if (!t || !t.isActive || t.platformOnly || !TENANT_SCOPES.has(t.dataScope)) {
      throw new AppError('VALIDATION_FAILED', 'Unknown role template', [{ path: 'templateKey', message: 'unknown' }]);
    }
    // Permissions of modules the organization does not have are left out (they cannot be selected, F.6).
    const usable = t.permissionKeys.filter((k) => {
      const e = ctx.cat.byKey.get(k);
      return isTenantPermission(e) && !unavailableReason(e, ctx.modules);
    });
    const labels = (t.labels ?? {}) as Record<string, string | undefined>;
    const locale = tenantLocale({ policyDefaults: tenant?.policyDefaults ?? null });
    const keys = [...new Set(usable)].sort();
    return this.insert(
      auth,
      {
        key: input.key ?? t.key,
        // Default name in the organization's language (review L8), English as the fallback.
        name: input.name ?? labels[locale] ?? labels.en ?? t.key,
        dataScope: t.dataScope as DataScope,
        scopeMaxDepth: t.scopeMaxDepth ?? null,
        permissionKeys: keys,
        templateKey: t.key,
      },
      calculateChannel(ctx.cat, keys, ctx.modules),
      input.reason,
      'created_from_template',
      { templateKey: t.key, omittedPermissions: t.permissionKeys.filter((k) => !usable.includes(k)) },
    );
  }

  async clone(auth: AuthContext, id: string, input: z.infer<typeof RoleCloneRequest>) {
    const ctx = await this.ctx(auth.tenantId);
    const src = await this.prisma.withTenant(auth.tenantId, (tx) => this.find(tx, id));
    const keys = src.permissionKeys.filter((k) => {
      const e = ctx.cat.byKey.get(k);
      return isTenantPermission(e) && !unavailableReason(e, ctx.modules);
    });
    return this.insert(
      auth,
      {
        key: input.key,
        name: input.name,
        description: src.description,
        dataScope: src.dataScope,
        scopeMaxDepth: src.scopeMaxDepth,
        permissionKeys: [...new Set(keys)].sort(),
        policyPriority: src.policyPriority,
        templateKey: src.templateKey,
      },
      calculateChannel(ctx.cat, keys, ctx.modules),
      input.reason,
      'cloned',
      { sourceRoleId: src.id, sourceKey: src.key },
    );
  }

  async update(auth: AuthContext, id: string, input: z.infer<typeof RoleUpdateRequest>) {
    const ctx = await this.ctx(auth.tenantId);
    const keys = input.permissionKeys ? this.validateKeys(input.permissionKeys, ctx) : null;
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const role = await this.lock(tx, id, input.version);
      const nextKeys = keys ?? role.permissionKeys;
      const calc = calculateChannel(ctx.cat, nextKeys, ctx.modules);
      let status: RoleStatus = role.status;
      if (role.status === 'DRAFT' || role.status === 'PENDING_CHANNEL_CONFIRMATION') {
        status = calc === 'NONE' ? 'DRAFT' : 'PENDING_CHANNEL_CONFIRMATION';
      } else if (role.status === 'ACTIVE' || role.status === 'RECONFIRMATION_REQUIRED') {
        if (calc === 'NONE') {
          throw new AppError(
            'VALIDATION_FAILED',
            'An active role needs at least one permission; deactivate it instead',
            [{ path: 'permissionKeys', message: 'empty' }],
          );
        }
        // Users keep the previous confirmed channel until the Org Admin confirms the new one (F.6).
        status = calc === role.confirmedChannel ? 'ACTIVE' : 'RECONFIRMATION_REQUIRED';
      }
      await this.assertTransition(tx, role.status, status, 'permissions_changed');
      // System roles are editable too, but never so that the organization (or the actor) loses role management.
      const updated = await keepRoleManagers(tx, auth.userId, () =>
        tx.role.update({
          where: { id: role.id },
          data: {
            name: input.name,
            description: input.description,
            dataScope: input.dataScope,
            // A scope change without a depth drops the depth (a depth belongs to the scope it was set with).
            scopeMaxDepth:
              input.scopeMaxDepth !== undefined
                ? this.scopeDepth(input.dataScope ?? role.dataScope, input.scopeMaxDepth)
                : input.dataScope !== undefined && input.dataScope !== role.dataScope
                  ? null
                  : undefined,
            policyPriority: input.policyPriority,
            permissionKeys: nextKeys,
            calculatedChannel: calc,
            status,
            version: { increment: 1 },
          },
        }),
      );
      return this.commit(tx, auth, 'updated', role, updated, input.reason, { roleIds: [role.id] });
    });
  }

  async confirmChannel(auth: AuthContext, id: string, input: z.infer<typeof RoleConfirmChannelRequest>) {
    const ctx = await this.ctx(auth.tenantId);
    try {
      return await this.confirmIn(auth, id, input, ctx);
    } catch (e) {
      // CHANNEL_CHANGED: store the recalculated channel first (own transaction — the failed one rolled back), so the
      // role list shows what must be confirmed and the next confirm with that value succeeds (no UI loop, review M8).
      const calc =
        e instanceof AppError && e.code === 'CONFLICT'
          ? (e.details as { calculatedChannel?: unknown } | undefined)?.calculatedChannel
          : undefined;
      if (typeof calc === 'string') {
        await this.prisma.withTenant(auth.tenantId, (tx) =>
          tx.role.updateMany({
            where: { id, deletedAt: null, NOT: { calculatedChannel: calc } },
            data: { calculatedChannel: calc },
          }),
        );
      }
      throw e;
    }
  }

  private confirmIn(
    auth: AuthContext,
    id: string,
    input: z.infer<typeof RoleConfirmChannelRequest>,
    ctx: Ctx,
  ): Promise<AdminRoleDetail & { revokedSessions: number }> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const role = await this.lock(tx, id, input.version);
      await this.assertTransition(tx, role.status, 'ACTIVE', 'confirm_channel');
      if (role.status === 'ACTIVE') {
        throw new AppError('INVALID_TRANSITION', 'The channel of this role is already confirmed', {
          from: role.status,
        });
      }
      // Recalculated now: a module switched off since the last edit may have changed the channel.
      const calc = calculateChannel(ctx.cat, role.permissionKeys, ctx.modules);
      if (calc === 'NONE' || calc !== input.channel) {
        throw new AppError('CONFLICT', 'The calculated channel has changed; review it before confirming', {
          reason: 'CHANNEL_CHANGED',
          calculatedChannel: calc,
        });
      }
      const updated = await tx.role.update({
        where: { id: role.id },
        data: {
          status: 'ACTIVE',
          calculatedChannel: calc,
          confirmedChannel: calc,
          confirmedAt: new Date(),
          confirmedBy: auth.userId,
          version: { increment: 1 },
        },
      });
      return this.commit(
        tx,
        auth,
        'channel_confirmed',
        role,
        updated,
        input.reason,
        { roleIds: [role.id] },
        {
          previousChannel: role.confirmedChannel,
          channel: calc,
        },
      );
    });
  }

  async deactivate(auth: AuthContext, id: string, input: z.infer<typeof RoleDeactivateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      // The people first, in one order, then the role: giving a person other roles locks the person and then needs the
      // role (user_roles points to it). The other way round the two wait for each other.
      await tx.$queryRaw`
        SELECT u.id FROM users u WHERE u.id IN (SELECT ur.user_id FROM user_roles ur WHERE ur.role_id = ${id}::uuid)
         ORDER BY u.id FOR NO KEY UPDATE`;
      const role = await this.lock(tx, id, input.version);
      if (role.isSystem) {
        throw new AppError('INVALID_TRANSITION', 'System roles cannot be deactivated', { reason: 'SYSTEM_ROLE' });
      }
      await this.assertTransition(tx, role.status, 'INACTIVE', 'deactivate');
      if (role.status === 'INACTIVE') throw new AppError('INVALID_TRANSITION', 'The role is already inactive');
      const holders = await this.holderCount(tx, role.id);
      let moved: string[] = [];
      if (holders && !input.reassignToRoleId) {
        throw new AppError('INVALID_TRANSITION', 'Users still hold this role; reassign them first', {
          reason: 'ROLE_IN_USE',
          userCount: holders,
        });
      }
      let target: Role | null = null;
      if (holders && input.reassignToRoleId) {
        target = await tx.role.findFirst({ where: { id: input.reassignToRoleId, deletedAt: null } });
        if (!target || target.id === role.id || !granting(target.status)) {
          throw new AppError('VALIDATION_FAILED', 'Reassign to an active role', [
            { path: 'reassignToRoleId', message: 'must be another ACTIVE role' },
          ]);
        }
      }
      // Reassignment + deactivation must leave someone (and the actor, if they had it) able to manage roles.
      const updated = await keepRoleManagers(tx, auth.userId, async () => {
        if (target) {
          // P7-B1: the dated role history records the move (trigger on user_roles) with this actor / reason
          await roleChangeContext(tx, { actorUserId: auth.userId, reason: input.reason, source: 'ROLE_REASSIGN' });
          // Set-based move (no per-holder statements): holders get the target role, then lose this one. Exited
          // people get nothing new (SEC2-L3: their dated grants ended with the exit; no new open period).
          await tx.$executeRaw`
            INSERT INTO user_roles (id, tenant_id, user_id, role_id, created_at)
            SELECT gen_random_uuid(), ur.tenant_id, ur.user_id, ${target.id}::uuid, now()
            FROM user_roles ur JOIN users u ON u.id = ur.user_id AND u.status <> 'EXITED'
            WHERE ur.role_id = ${role.id}::uuid
            ON CONFLICT (tenant_id, user_id, role_id) DO NOTHING`;
          const held = await tx.userRole.findMany({ where: { roleId: role.id }, select: { userId: true } });
          await tx.userRole.deleteMany({ where: { roleId: role.id } });
          moved = held.map((r) => r.userId);
        }
        return tx.role.update({ where: { id: role.id }, data: { status: 'INACTIVE', version: { increment: 1 } } });
      });
      // Former holders are re-checked through the role they now hold.
      const revoke: RevokeTarget | null = target ? { roleIds: [target.id] } : null;
      const out = await this.commit(tx, auth, 'deactivated', role, updated, input.reason, revoke, {
        reassignToRoleId: input.reassignToRoleId ?? null,
        reassignedUsers: holders,
      });
      // after the new version of the permissions, as when a person gets other roles
      for (const userId of moved)
        await this.lifecycle?.emit(tx, { tenantId: auth.tenantId, userId, change: 'ROLES_CHANGED' });
      return out;
    });
  }

  async activate(auth: AuthContext, id: string, input: { reason: string; version: number }) {
    const ctx = await this.ctx(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const role = await this.lock(tx, id, input.version);
      if (role.status !== 'INACTIVE') {
        throw new AppError('INVALID_TRANSITION', 'Only an inactive role can be activated', { from: role.status });
      }
      const calc = calculateChannel(ctx.cat, role.permissionKeys, ctx.modules);
      const status: RoleStatus =
        calc === 'NONE' ? 'DRAFT' : calc === role.confirmedChannel ? 'ACTIVE' : 'PENDING_CHANNEL_CONFIRMATION';
      await this.assertTransition(tx, role.status, status, 'activate');
      const updated = await tx.role.update({
        where: { id: role.id },
        data: { status, calculatedChannel: calc, version: { increment: 1 } },
      });
      return this.commit(tx, auth, 'activated', role, updated, input.reason, { roleIds: [role.id] });
    });
  }

  async remove(auth: AuthContext, id: string, input: { reason: string; version: number }) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const role = await this.lock(tx, id, input.version);
      if (role.isSystem) throw new AppError('CONFLICT', 'System roles cannot be deleted', { reason: 'SYSTEM_ROLE' });
      const holders = await this.holderCount(tx, role.id);
      if (holders) {
        throw new AppError('CONFLICT', 'Users still hold this role', {
          reason: 'ROLE_IN_USE',
          userCount: holders,
        });
      }
      if (role.confirmedChannel) {
        throw new AppError('CONFLICT', 'A role that was ever active cannot be deleted; deactivate it instead', {
          reason: 'WAS_ACTIVE',
        });
      }
      const updated = await tx.role.update({
        where: { id: role.id },
        data: { deletedAt: new Date(), version: { increment: 1 } },
      });
      const out = await this.commit(tx, auth, 'deleted', role, updated, input.reason, null);
      return { deleted: true as const, id: out.id, revokedSessions: out.revokedSessions };
    });
  }
}
