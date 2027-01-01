import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { SharedCache } from '../prisma/shared-cache.js';
import { GRANTING_ROLE_STATUSES } from '../rbac/authz.service.js';
import { ScopeService } from '../rbac/scope.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { PERM } from '../rbac/permission-keys.js';
import {
  cleanPolicy,
  crossFieldIssues,
  layerEnabled,
  orgLayer,
  type OverrideLayer,
  type PolicyDoc,
  type PolicyFieldDef,
  resolvePolicy,
  validatePolicy,
  withLegacyKeys,
} from './policy-engine.js';

type FieldView = PolicyFieldDef & {
  labels: Record<string, string>;
  unit: string | null;
  sortOrder: number;
  future: boolean;
};
const TTL_MS = 30_000;
type Input = { policy: unknown; reason: string; version: number };

function parsed(fields: readonly PolicyFieldDef[], doc: unknown, override = false): PolicyDoc {
  const r = validatePolicy(fields, doc, { override });
  if (!r.ok) throw new AppError('VALIDATION_FAILED', 'Invalid policy', r.issues);
  return r.policy;
}
const conflict = (current: number) =>
  new AppError('CONFLICT', 'The policy was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });

/**
 * Policy engine (PHASE4_CONTRACT §6): Organization → Role → Employee over platform field definitions. Organization
 * values live in tenants.policy_settings (sections + mirrored legacy keys), role / employee overrides in their own
 * FORCE-RLS tables. Every write: validation with paths, optimistic version, audit with reason (sensitive),
 * config_version bump (the phone re-reads bootstrap).
 */
@Injectable()
export class PolicyService {
  private readonly cache: SharedCache<'fields', FieldView[]>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
    private readonly scope: ScopeService,
  ) {
    this.cache = new SharedCache(prisma, { ttlMs: TTL_MS, load: (db) => this.loadFields(db) });
  }

  fields(): Promise<FieldView[]> {
    return this.cache.get('fields');
  }

  private async loadFields(db: Tx): Promise<FieldView[]> {
    const rows = await db.policyField.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { path: 'asc' }],
    });
    return rows.map((r) => ({
      path: r.path,
      section: r.section,
      kind: r.kind,
      options: r.options,
      minValue: r.minValue,
      maxValue: r.maxValue,
      isInteger: r.isInteger,
      defaultValue: r.defaultValue,
      legacyKey: r.legacyKey,
      orgOnly: r.orgOnly,
      future: r.future,
      labels: (r.labels ?? {}) as Record<string, string>,
      unit: r.unit,
      sortOrder: r.sortOrder,
    }));
  }

  private fieldViews(fields: FieldView[]) {
    return fields.map((f) => ({
      path: f.path,
      section: f.section,
      kind: f.kind,
      options: f.options,
      min: f.minValue,
      max: f.maxValue,
      integer: f.isInteger,
      unit: f.unit,
      default: f.defaultValue,
      orgOnly: f.orgOnly === true,
      future: f.future === true,
      labels: f.labels,
    }));
  }

  /**
   * Effective policy of the organization layer alone (defaults of the fields + the organization's own values) inside the
   * caller's transaction: settings that only the organization holds (orgOnly), read by jobs. `field` gives the field's
   * row (limits), or null when the field is not active.
   */
  async orgEffectiveIn(tx: Tx, tenantId: string) {
    const fields = await this.fields();
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
    const { effective } = resolvePolicy(fields, { org: orgLayer(fields, t.policyDefaults), roles: [], user: {} });
    return { effective, field: (path: string) => fields.find((f) => f.path === path) ?? null };
  }

  /** Effective policy of a user inside the caller's transaction (bootstrap, sync, effective-policy endpoint). */
  async effectiveFor(tx: Tx, tenantId: string, userId: string) {
    const fields = await this.fields();
    const [tenant, links, userOverride] = await Promise.all([
      tx.tenant.findUnique({ where: { id: tenantId }, select: { policyDefaults: true } }),
      tx.userRole.findMany({ where: { userId }, select: { roleId: true } }),
      tx.userPolicyOverride.findUnique({ where: { tenantId_userId: { tenantId, userId } } }),
    ]);
    const roles = links.length
      ? await tx.role.findMany({
          where: {
            id: { in: links.map((l) => l.roleId) },
            deletedAt: null,
            status: { in: [...GRANTING_ROLE_STATUSES] },
          },
          select: { id: true, key: true, policyPriority: true },
        })
      : [];
    const overrides = roles.length
      ? await tx.rolePolicyOverride.findMany({ where: { roleId: { in: roles.map((r) => r.id) } } })
      : [];
    const byRole = new Map(overrides.map((o) => [o.roleId, o.policy]));
    return resolvePolicy(fields, {
      org: orgLayer(fields, tenant?.policyDefaults),
      roles: roles.map((r) => ({ key: r.key, priority: r.policyPriority, policy: byRole.get(r.id) ?? {} })),
      user: userOverride?.policy ?? {},
    });
  }

  /**
   * Effective policies of many users in five queries (field jobs over 10 000 employees, review M3 / M14): the same
   * Organization → Role → Employee resolution as {@link effectiveFor}, users without roles or overrides share the
   * organization layer.
   */
  async effectiveForMany(
    tx: Tx,
    tenantId: string,
    userIds: readonly string[],
  ): Promise<Map<string, ReturnType<typeof resolvePolicy>>> {
    const out = new Map<string, ReturnType<typeof resolvePolicy>>();
    if (!userIds.length) return out;
    const fields = await this.fields();
    const ids = [...new Set(userIds)];
    const [tenant, links, userOverrides] = await Promise.all([
      tx.tenant.findUnique({ where: { id: tenantId }, select: { policyDefaults: true } }),
      tx.userRole.findMany({ where: { userId: { in: ids } }, select: { userId: true, roleId: true } }),
      tx.userPolicyOverride.findMany({ where: { tenantId, userId: { in: ids } } }),
    ]);
    const roleIds = [...new Set(links.map((l) => l.roleId))];
    const roles = roleIds.length
      ? await tx.role.findMany({
          where: { id: { in: roleIds }, deletedAt: null, status: { in: [...GRANTING_ROLE_STATUSES] } },
          select: { id: true, key: true, policyPriority: true },
        })
      : [];
    const overrides = roles.length
      ? await tx.rolePolicyOverride.findMany({ where: { roleId: { in: roles.map((r) => r.id) } } })
      : [];
    const byRole = new Map(overrides.map((o) => [o.roleId, o.policy]));
    const roleById = new Map(roles.map((r) => [r.id, r]));
    const rolesOf = new Map<string, string[]>();
    for (const l of links)
      if (roleById.has(l.roleId)) rolesOf.set(l.userId, [...(rolesOf.get(l.userId) ?? []), l.roleId]);
    const userPol = new Map(userOverrides.map((u) => [u.userId, u.policy]));
    const org = orgLayer(fields, tenant?.policyDefaults);
    const memo = new Map<string, ReturnType<typeof resolvePolicy>>();
    for (const id of ids) {
      const rs = (rolesOf.get(id) ?? []).sort();
      const own = userPol.get(id);
      // identical role sets without an employee override resolve to the same policy
      const key = own ? `u:${id}` : `r:${rs.join(',')}`;
      let res = memo.get(key);
      if (!res) {
        res = resolvePolicy(fields, {
          org,
          roles: rs.map((r) => {
            const role = roleById.get(r)!;
            return { key: role.key, priority: role.policyPriority, policy: byRole.get(r) ?? {} };
          }),
          user: own ?? {},
        });
        memo.set(key, res);
      }
      out.set(id, res);
    }
    return out;
  }

  // ───────────────────────────── Organization ─────────────────────────────

  async getOrg(auth: AuthContext) {
    const fields = await this.fields();
    const t = await this.prisma.client.tenant.findUniqueOrThrow({
      where: { id: auth.tenantId },
      select: { policyDefaults: true, policyVersion: true },
    });
    const policy = orgLayer(fields, t.policyDefaults);
    const { effective, sources } = resolvePolicy(fields, { org: policy, roles: [], user: {} });
    return { policy, effective, sources, fields: this.fieldViews(fields), version: t.policyVersion };
  }

  /**
   * Replaces the organization's own values (paths not sent fall back to the platform default). `version` =
   * tenants.policy_version — the policy's own counter, so unrelated configuration changes never conflict (M16).
   */
  async putOrg(auth: AuthContext, input: Input) {
    const fields = await this.fields();
    const policy = parsed(fields, input.policy);
    await this.prisma.withTenant(auth.tenantId, (tx) => this.putOrgIn(tx, auth, fields, policy, input));
    return this.getOrg(auth);
  }

  /**
   * Organization-level policy of some sections only (module settings, P7-B2): `patch` = `{section: {field: value}}`
   * merged over the organization's current values (other sections untouched), then the PUT path (validation, version,
   * audit, config bump) inside the caller's transaction. Returns the new policy version.
   */
  async patchOrgIn(
    tx: Tx,
    auth: AuthContext,
    patch: Record<string, Record<string, unknown>>,
    input: { reason: string; version: number },
  ): Promise<number> {
    const fields = await this.fields();
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { policyDefaults: true } });
    const current = orgLayer(fields, t.policyDefaults) as Record<string, Record<string, unknown>>;
    const merged: Record<string, Record<string, unknown>> = { ...current };
    for (const [section, vals] of Object.entries(patch)) merged[section] = { ...(current[section] ?? {}), ...vals };
    const policy = parsed(fields, merged);
    await this.putOrgIn(tx, auth, fields, policy, { ...input, policy: merged });
    return (await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { policyVersion: true } }))
      .policyVersion;
  }

  private async putOrgIn(tx: Tx, auth: AuthContext, fields: FieldView[], policy: PolicyDoc, input: Input) {
    const sections = new Set(fields.map((f) => f.section));
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${auth.tenantId}::uuid FOR UPDATE`;
    const t = await tx.tenant.findUniqueOrThrow({
      where: { id: auth.tenantId },
      select: { policyDefaults: true, policyVersion: true },
    });
    if (t.policyVersion !== input.version) throw conflict(t.policyVersion);
    const before = orgLayer(fields, t.policyDefaults);
    // §4.2d: rules between fields of the organization, on what is in effect before and after
    const effective = (org: unknown) => resolvePolicy(fields, { org: org, roles: [], user: {} }).effective;
    const cross = crossFieldIssues(effective(before), effective(policy));
    if (cross.length) throw new AppError('VALIDATION_FAILED', 'Invalid policy', cross);
    const raw = (t.policyDefaults && typeof t.policyDefaults === 'object' ? t.policyDefaults : {}) as Record<
      string,
      unknown
    >;
    // Keep non-policy keys (auth, locale, …) and the non-policy fields inside shared sections (device.maxPerUser).
    const base: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!sections.has(k)) base[k] = v;
      else if (v && typeof v === 'object') {
        const kept = Object.fromEntries(
          Object.entries(v as Record<string, unknown>).filter(([f]) => !fields.some((x) => x.path === `${k}.${f}`)),
        );
        if (Object.keys(kept).length) base[k] = kept;
      }
    }
    for (const [s, vals] of Object.entries(policy)) base[s] = { ...(base[s] ?? {}), ...vals };
    const next = withLegacyKeys(fields, base, policy);
    await tx.tenant.update({
      where: { id: auth.tenantId },
      data: { policyDefaults: next as Prisma.InputJsonValue, policyVersion: { increment: 1 } },
    });
    await this.record(tx, auth, 'policy.org_updated', 'tenant', auth.tenantId, before, policy, input.reason);
  }

  /**
   * A non-empty override write needs its layer switched on by the organization (S04-184) → else 409 CONFLICT
   * details.reason OVERRIDE_LAYER_DISABLED. Clearing (`{}`) is always allowed.
   */
  private async assertLayer(
    tx: Tx,
    tenantId: string,
    fields: readonly PolicyFieldDef[],
    layer: OverrideLayer,
    policy: PolicyDoc,
  ) {
    if (!Object.keys(policy).length) return;
    const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { policyDefaults: true } });
    if (!layerEnabled(fields, orgLayer(fields, t?.policyDefaults), layer)) {
      throw new AppError('CONFLICT', 'This organization does not allow this kind of policy override', {
        reason: 'OVERRIDE_LAYER_DISABLED',
        layer,
      });
    }
  }

  // ───────────────────────────── Role overrides ─────────────────────────────

  private async role(tx: Tx, id: string) {
    const r = await tx.role.findFirst({ where: { id, deletedAt: null }, select: { id: true, key: true } });
    if (!r) throw new AppError('NOT_FOUND', 'Role not found');
    return r;
  }

  async getRole(auth: AuthContext, roleId: string) {
    const fields = await this.fields();
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.role(tx, roleId);
      const o = await tx.rolePolicyOverride.findUnique({
        where: { tenantId_roleId: { tenantId: auth.tenantId, roleId } },
      });
      return { policy: cleanPolicy(fields, o?.policy ?? {}), version: o?.version ?? 0 };
    });
  }

  /** version 0 = no override yet. An empty policy clears the override. */
  async putRole(auth: AuthContext, roleId: string, input: Input) {
    const fields = await this.fields();
    const policy = parsed(fields, input.policy, true);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const role = await this.role(tx, roleId);
      await this.assertLayer(tx, auth.tenantId, fields, 'ROLE', policy);
      await tx.$queryRaw`SELECT id FROM roles WHERE id = ${roleId}::uuid FOR UPDATE`;
      const o = await tx.rolePolicyOverride.findUnique({
        where: { tenantId_roleId: { tenantId: auth.tenantId, roleId } },
      });
      if ((o?.version ?? 0) !== input.version) throw conflict(o?.version ?? 0);
      const saved = o
        ? await tx.rolePolicyOverride.update({
            where: { id: o.id },
            data: { policy: policy as Prisma.InputJsonValue, version: { increment: 1 }, updatedBy: auth.userId },
          })
        : await tx.rolePolicyOverride.create({
            data: { tenantId: auth.tenantId, roleId, policy: policy as Prisma.InputJsonValue, updatedBy: auth.userId },
          });
      await this.record(
        tx,
        auth,
        'policy.role_override_updated',
        'role',
        role.id,
        cleanPolicy(fields, o?.policy ?? {}),
        policy,
        input.reason,
        { roleKey: role.key },
      );
      return { policy, version: saved.version };
    });
  }

  // ───────────────────────────── Employee overrides ─────────────────────────────

  /** The user, in the caller's scope FOR `permission` (CR-006) → else 404. */
  private async user(tx: Tx, auth: AuthContext, id: string, permission: string = PERM.orgProfileView) {
    const u = await tx.user.findUnique({ where: { id }, select: { id: true } });
    if (!u) throw new AppError('NOT_FOUND', 'User not found');
    await this.scope.assertVisible(tx, this.scope.visible(auth, permission), u.id);
    return u;
  }

  async getUser(auth: AuthContext, userId: string) {
    const fields = await this.fields();
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.user(tx, auth, userId);
      const o = await tx.userPolicyOverride.findUnique({
        where: { tenantId_userId: { tenantId: auth.tenantId, userId } },
      });
      return { policy: cleanPolicy(fields, o?.policy ?? {}), version: o?.version ?? 0 };
    });
  }

  async putUser(auth: AuthContext, userId: string, input: Input) {
    // Nobody writes a policy exception for themselves (audit L-6) — another policy manager must do it.
    if (userId === auth.userId) {
      throw new AppError('FORBIDDEN', 'You cannot set a policy override for yourself', {
        reason: 'SELF_OVERRIDE',
        permission: 'org.policy.manage',
      });
    }
    const fields = await this.fields();
    const policy = parsed(fields, input.policy, true);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.user(tx, auth, userId, PERM.orgPolicyManage);
      await this.assertLayer(tx, auth.tenantId, fields, 'USER', policy);
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      const o = await tx.userPolicyOverride.findUnique({
        where: { tenantId_userId: { tenantId: auth.tenantId, userId } },
      });
      if ((o?.version ?? 0) !== input.version) throw conflict(o?.version ?? 0);
      const saved = o
        ? await tx.userPolicyOverride.update({
            where: { id: o.id },
            data: { policy: policy as Prisma.InputJsonValue, version: { increment: 1 }, updatedBy: auth.userId },
          })
        : await tx.userPolicyOverride.create({
            data: { tenantId: auth.tenantId, userId, policy: policy as Prisma.InputJsonValue, updatedBy: auth.userId },
          });
      await this.record(
        tx,
        auth,
        'policy.user_override_updated',
        'user',
        userId,
        cleanPolicy(fields, o?.policy ?? {}),
        policy,
        input.reason,
      );
      return { policy, version: saved.version };
    });
  }

  async effective(auth: AuthContext, userId: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.user(tx, auth, userId);
      return this.effectiveFor(tx, auth.tenantId, userId);
    });
  }

  private async record(
    tx: Tx,
    auth: AuthContext,
    action: string,
    entity: string,
    entityId: string,
    before: PolicyDoc,
    after: PolicyDoc,
    reason: string,
    metadata: Record<string, unknown> = {},
  ) {
    await this.config.bump(tx, auth.tenantId, {
      changeType: 'policies',
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity,
      entityId,
      before,
      after,
      reason,
      metadata: { sensitive: true, ...metadata },
    });
  }
}
