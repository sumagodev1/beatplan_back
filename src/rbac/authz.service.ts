import { Injectable } from '@nestjs/common';
import type { LoginChannel } from '../contracts/auth.js';
import type { DataScope, RoleStatus } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import {
  calculateChannel,
  isTenantPermission,
  PermissionCatalogueService,
  unavailableReason,
} from './catalogue.service.js';
import { grantedChannel, unionChannels } from './channel.js';
import { type RevokeTarget, revokeLostChannels } from './revocation.js';
import { broadestGrant, grantOf, OWN_GRANT, type ScopeGrant } from './scope.js';

/** Role states that grant permissions and channels (§3: DRAFT / PENDING / INACTIVE grant nothing). */
export const GRANTING_ROLE_STATUSES: readonly RoleStatus[] = ['ACTIVE', 'RECONFIRMATION_REQUIRED'];

export { SCOPE_BREADTH } from './scope.js';

export type GrantingRole = {
  id: string;
  key: string;
  name: string;
  status: RoleStatus;
  dataScope: DataScope;
  scopeMaxDepth: number | null;
  policyPriority: number;
  confirmedChannel: string | null;
};

/**
 * Effective authorization of one user: permissions ∪, channels ∪ confirmed, and the data scope PER PERMISSION
 * (CR-006: the broadest scope among the granting roles that hold that permission). `dataScope` / `dataScopeGrant` =
 * the broadest over all granting roles — for display only, never for filtering.
 */
export type EffectiveAuthz = {
  userId: string;
  permissions: ReadonlySet<string>;
  channels: LoginChannel[];
  dataScope: DataScope;
  dataScopeGrant: ScopeGrant;
  scopes: ReadonlyMap<string, ScopeGrant>;
  roles: GrantingRole[];
  authzVersion: number;
};

export type TenantRef = { id: string; authzVersion: number; entitlementVersion: number; timezone: string };
type CacheEntry = { key: string; value: EffectiveAuthz };
const MAX_CACHE = 5000;

/**
 * Effective authorization read from the database (never from the token / client), cached per user by
 * (tenant authz_version, user version, entitlement_version, subscription active today): any role, assignment, scope
 * or plan change bumps one of them and a date-based subscription expiry flips the last one, so a cached entry can
 * never outlive the change that invalidated it (M.2 #18). Eviction is LRU (oldest entry first).
 */
@Injectable()
export class AuthzService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogue: PermissionCatalogueService,
    private readonly entitlements: EntitlementService,
  ) {}

  /**
   * Modules of the plan (channel calculation: unselectable permissions never add a channel, F.6) and the modules in
   * effect today (permissions: none while the subscription is inactive).
   */
  async modules(
    tenant: TenantRef,
    tx?: Tx,
  ): Promise<{ plan: ReadonlySet<string>; active: ReadonlySet<string>; on: boolean }> {
    const s = await this.entitlements.snapshot(tenant, tx);
    // P7-B2: channels follow the subscription's modules (an organization switching a module off never forces a role
    // reconfirmation); permissions follow the modules in effect (subscription minus the organization's switches).
    const plan = new Set(
      enabledModules({ ...s.entitlements, modules: s.subscriptionModules ?? s.entitlements.modules }),
    );
    const active = new Set(enabledModules(s.entitlements));
    return { plan, active: s.subscriptionActive ? active : new Set(), on: s.subscriptionActive };
  }

  /** Cached effective authorization (request path). `userVersion` comes from the user row the guard already read. */
  async get(tenant: TenantRef, userId: string, userVersion: number): Promise<EffectiveAuthz> {
    const cacheKey = `${tenant.id}:${userId}`;
    const { on } = await this.modules(tenant);
    const versionKey = `${tenant.authzVersion}:${userVersion}:${tenant.entitlementVersion}:${on ? 1 : 0}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.key === versionKey) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, hit);
      return hit.value;
    }
    const value = await this.prisma.withTenant(tenant.id, (tx) => this.resolve(tx, tenant, userId));
    this.cache.delete(cacheKey);
    if (this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(cacheKey, { key: versionKey, value });
    return value;
  }

  /** Uncached resolution inside the caller's tenant transaction (login, refresh, role changes). */
  async resolve(tx: Tx, tenant: TenantRef, userId: string): Promise<EffectiveAuthz> {
    // one query after the other, all on this transaction's connection
    const cat = await this.catalogue.loadTx(tx);
    const modules = await this.modules(tenant, tx);
    const links = await tx.userRole.findMany({ where: { userId }, select: { roleId: true } });
    const roles = links.length
      ? await tx.role.findMany({
          where: {
            id: { in: links.map((l) => l.roleId) },
            deletedAt: null,
            status: { in: [...GRANTING_ROLE_STATUSES] },
          },
          orderBy: { key: 'asc' },
        })
      : [];
    const permissions = new Set<string>();
    const perKey = new Map<string, ScopeGrant[]>();
    for (const r of roles) {
      const g = grantOf(r.dataScope, r.scopeMaxDepth);
      for (const k of r.permissionKeys) {
        const e = cat.byKey.get(k);
        if (isTenantPermission(e) && unavailableReason(e, modules.active) === null) {
          permissions.add(k);
          const list = perKey.get(k) ?? [];
          list.push(g);
          perKey.set(k, list);
        }
      }
    }
    // CR-006: per permission, the broadest scope among the roles that hold IT (never a scope from a role lacking it).
    const scopes = new Map<string, ScopeGrant>();
    for (const [k, gs] of perKey) scopes.set(k, broadestGrant(gs) ?? OWN_GRANT);
    const dataScopeGrant = broadestGrant(roles.map((r) => grantOf(r.dataScope, r.scopeMaxDepth))) ?? OWN_GRANT;
    const dataScope: DataScope = dataScopeGrant.scope;
    return {
      userId,
      permissions,
      scopes,
      dataScopeGrant,
      // Confirmed channel ∩ what the permissions calculate to on the current plan (M8: a module removed from the plan
      // can never keep a stale MOBILE / WEB channel alive).
      channels: unionChannels(
        roles.map((r) => grantedChannel(r.confirmedChannel, calculateChannel(cat, r.permissionKeys, modules.plan))),
      ),
      dataScope,
      roles: roles.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        status: r.status,
        dataScope: r.dataScope,
        scopeMaxDepth: grantOf(r.dataScope, r.scopeMaxDepth).maxDepth,
        policyPriority: r.policyPriority,
        confirmedChannel: r.confirmedChannel,
      })),
      authzVersion: tenant.authzVersion,
    };
  }

  /**
   * Revokes the live sessions (of `target`) that are on a channel their user no longer has, after a role change /
   * reassignment / rollback. Batched (one query per step, never a per-user resolve); runs inside the caller's tenant
   * transaction AFTER the change. Returns the number revoked.
   */
  async revokeLostChannelSessions(
    tx: Tx,
    tenant: TenantRef,
    target: RevokeTarget,
    now: Date,
    planModules?: ReadonlySet<string>,
  ): Promise<number> {
    const cat = await this.catalogue.loadTx(tx);
    const plan = planModules ?? (await this.modules(tenant)).plan;
    return revokeLostChannels(tx, cat, plan, target, now);
  }

  /** Bumps tenants.authz_version inside the change's transaction; returns the tenant ref with the new version. */
  async bump(tx: Tx, tenantId: string): Promise<TenantRef> {
    return tx.tenant.update({
      where: { id: tenantId },
      data: { authzVersion: { increment: 1 } },
      select: { id: true, authzVersion: true, entitlementVersion: true, timezone: true },
    });
  }
}
