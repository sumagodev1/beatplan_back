import { Injectable } from '@nestjs/common';
import type { LoginChannel } from '../contracts/auth.js';
import type { DataScope, RoleStatus } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import { isTenantPermission, PermissionCatalogueService, unavailableReason } from './catalogue.service.js';
import { unionChannels } from './channel.js';

/** Role states that grant permissions and channels (§3: DRAFT / PENDING / INACTIVE grant nothing). */
export const GRANTING_ROLE_STATUSES: readonly RoleStatus[] = ['ACTIVE', 'RECONFIRMATION_REQUIRED'];

/** Breadth order of data scopes (§5): the broadest of the user's granting roles wins. */
export const SCOPE_BREADTH: Record<DataScope, number> = {
  OWN: 0,
  REPORTING_SUBTREE: 1,
  TERRITORY_SUBTREE: 2,
  ORG: 3,
};

export type GrantingRole = {
  id: string;
  key: string;
  name: string;
  status: RoleStatus;
  dataScope: DataScope;
  policyPriority: number;
  confirmedChannel: string | null;
};

/** Effective authorization of one user (permissions ∪, channels ∪ confirmed, broadest scope). */
export type EffectiveAuthz = {
  userId: string;
  permissions: ReadonlySet<string>;
  channels: LoginChannel[];
  dataScope: DataScope;
  roles: GrantingRole[];
  authzVersion: number;
};

type TenantRef = { id: string; authzVersion: number; entitlementVersion: number };
type CacheEntry = { key: string; value: EffectiveAuthz };
const MAX_CACHE = 5000;

/**
 * Effective authorization read from the database (never from the token / client), cached per user by
 * (tenant authz_version, user version, entitlement_version): any role, assignment, scope or plan change bumps one of
 * them, so a cached entry can never outlive the change that invalidated it (M.2 #18).
 */
@Injectable()
export class AuthzService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogue: PermissionCatalogueService,
    private readonly entitlements: EntitlementService,
  ) {}

  private async modules(tenant: TenantRef): Promise<ReadonlySet<string>> {
    const s = await this.entitlements.snapshot(tenant.id);
    return new Set(s.subscriptionActive ? enabledModules(s.entitlements) : []);
  }

  /** Cached effective authorization (request path). `userVersion` comes from the user row the guard already read. */
  async get(tenant: TenantRef, userId: string, userVersion: number): Promise<EffectiveAuthz> {
    const cacheKey = `${tenant.id}:${userId}`;
    const versionKey = `${tenant.authzVersion}:${userVersion}:${tenant.entitlementVersion}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.key === versionKey) return hit.value;
    const value = await this.prisma.withTenant(tenant.id, (tx) => this.resolve(tx, tenant, userId));
    if (this.cache.size >= MAX_CACHE) this.cache.clear();
    this.cache.set(cacheKey, { key: versionKey, value });
    return value;
  }

  /** Uncached resolution inside the caller's tenant transaction (login, refresh, role changes). */
  async resolve(tx: Tx, tenant: TenantRef, userId: string): Promise<EffectiveAuthz> {
    const [cat, modules, links] = await Promise.all([
      this.catalogue.load(),
      this.modules(tenant),
      tx.userRole.findMany({ where: { userId }, select: { roleId: true } }),
    ]);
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
    for (const r of roles) {
      for (const k of r.permissionKeys) {
        const e = cat.byKey.get(k);
        if (isTenantPermission(e) && unavailableReason(e, modules) === null) permissions.add(k);
      }
    }
    let dataScope: DataScope = 'OWN';
    for (const r of roles) if (SCOPE_BREADTH[r.dataScope] > SCOPE_BREADTH[dataScope]) dataScope = r.dataScope;
    return {
      userId,
      permissions,
      channels: unionChannels(roles.map((r) => r.confirmedChannel)),
      dataScope,
      roles: roles.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        status: r.status,
        dataScope: r.dataScope,
        policyPriority: r.policyPriority,
        confirmedChannel: r.confirmedChannel,
      })),
      authzVersion: tenant.authzVersion,
    };
  }

  /**
   * Revokes the live sessions of `userIds` that are on a channel the user no longer has (after a role change /
   * reassignment). Runs inside the caller's tenant transaction AFTER the change. Returns the number revoked.
   */
  async revokeLostChannelSessions(tx: Tx, tenant: TenantRef, userIds: Iterable<string>, now: Date): Promise<number> {
    let revoked = 0;
    for (const userId of new Set(userIds)) {
      const authz = await this.resolve(tx, tenant, userId);
      const sessions = await tx.session.findMany({
        where: { userId, revokedAt: null, channel: { notIn: authz.channels } },
        select: { id: true },
      });
      if (!sessions.length) continue;
      const ids = sessions.map((s) => s.id);
      await tx.session.updateMany({
        where: { id: { in: ids } },
        data: { revokedAt: now, revokeReason: 'CHANNEL_REMOVED' },
      });
      await tx.refreshToken.updateMany({
        where: { sessionId: { in: ids }, revokedAt: null },
        data: { revokedAt: now },
      });
      revoked += ids.length;
    }
    return revoked;
  }

  /** Bumps tenants.authz_version inside the change's transaction; returns the tenant ref with the new version. */
  async bump(tx: Tx, tenantId: string): Promise<TenantRef> {
    return tx.tenant.update({
      where: { id: tenantId },
      data: { authzVersion: { increment: 1 } },
      select: { id: true, authzVersion: true, entitlementVersion: true },
    });
  }
}
