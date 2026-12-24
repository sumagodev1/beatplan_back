import { Injectable } from '@nestjs/common';
import type { BillingPolicy } from '../contracts/billing.js';
import { addDays, dateToDay, todayIn } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import type { ErrorCode } from '../contracts/error-codes.js';
import type { Tenant } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { type EntitlementSnapshot, loadEntitlements } from './entitlement-loader.js';
import { enabledModules, LIMIT_KEYS, withinLimit } from './entitlements.js';

import { BILLING_POLICY_KEY, DEFAULT_BILLING_POLICY, parseBillingPolicy } from './billing-policy.js';

export { BILLING_POLICY_KEY, DEFAULT_BILLING_POLICY };

type TenantRef = Pick<Tenant, 'id' | 'entitlementVersion' | 'timezone'>;
/**
 * Runtime snapshot: `entitlements.modules` already has the organization's own module switches applied (I.2 module
 * settings, P7-B2) — a module the organization switched off answers MODULE_NOT_ENABLED like one outside the plan.
 * `subscriptionModules` = the modules of the subscription alone (role channel calculation, module settings screen).
 */
export type RuntimeSnapshot = EntitlementSnapshot & {
  subscriptionModules: Record<string, boolean>;
  /** Modules of the subscription the organization switched off */
  orgDisabled: string[];
};
type Cached = { version: number; loadedAt: number; snapshot: RuntimeSnapshot; policy: BillingPolicy };

/** Applies the organization's module switches (off only; a switch never turns on a module outside the plan). */
export function applyOrgModuleSwitches(snapshot: EntitlementSnapshot, offKeys: string[]): RuntimeSnapshot {
  const subscriptionModules = { ...snapshot.entitlements.modules };
  const modules = { ...subscriptionModules };
  const orgDisabled: string[] = [];
  for (const k of offKeys)
    if (modules[k]) {
      modules[k] = false;
      orgDisabled.push(k);
    }
  return {
    ...snapshot,
    entitlements: { ...snapshot.entitlements, modules },
    subscriptionModules,
    orgDisabled: orgDisabled.sort(),
  };
}

export type EntitlementCheck = {
  key: string;
  allowed: boolean;
  kind: 'MODULE' | 'LIMIT' | 'FEATURE' | 'UNKNOWN';
  /** LIMIT only (null = unlimited) */
  limit?: number | null;
  /** Error code a caller should raise when not allowed */
  code?: ErrorCode;
};

/** Cache entries are refreshed at least this often even without a version change (date-based expiry, safety). */
const MAX_AGE_MS = 5 * 60_000;

/**
 * Entitlement engine (S04-124..128, I.1 Entitlements). `checkEntitlement(tenant, key)` answers for a MODULE, LIMIT or
 * FEATURE key from the server-side subscription (plan + add-ons + Super Admin overrides) — never from client input.
 * Results are cached per tenant and keyed by tenants.entitlement_version, which every subscription / add-on /
 * override change increments (the guard chain already loads the tenant row, so a stale cache is never used).
 * A subscription that is EXPIRED / CANCELLED, missing, or past its end date + grace days → SUBSCRIPTION_EXPIRED.
 */
@Injectable()
export class EntitlementService {
  private readonly cache = new Map<string, Cached>();

  constructor(private readonly prisma: PrismaService) {}

  /**
   * `tx` = the caller's open tenant transaction: a cold cache is then read on that connection. Taking a second one while
   * holding the first blocks the whole pool as soon as every connection is held by such a caller (e.g. everybody signs
   * in after a restart). That result is not kept, because the caller's transaction may still be rolled back.
   */
  private async load(tenant: TenantRef, tx?: Tx): Promise<Cached> {
    const hit = this.cache.get(tenant.id);
    if (hit && hit.version === tenant.entitlementVersion && Date.now() - hit.loadedAt < MAX_AGE_MS) return hit;
    const read = async (t: Tx) => {
      const base = await loadEntitlements(t, tenant.id);
      const off = await t.tenantModuleSetting.findMany({ where: { enabled: false }, select: { moduleKey: true } });
      return applyOrgModuleSwitches(
        base,
        off.map((o) => o.moduleKey),
      );
    };
    const snapshot = tx ? await read(tx) : await this.prisma.withTenant(tenant.id, read);
    const policyRow = await (tx ?? this.prisma.client).platformSetting.findUnique({
      where: { key: BILLING_POLICY_KEY },
    });
    const entry: Cached = {
      version: tenant.entitlementVersion,
      loadedAt: Date.now(),
      snapshot,
      policy: parseBillingPolicy(policyRow?.value ?? DEFAULT_BILLING_POLICY),
    };
    if (tx) return entry;
    this.cache.set(tenant.id, entry);
    if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value as string);
    return entry;
  }

  /** Drops the cached entry (the version check makes this optional; used right after a local change). */
  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
  }

  /** Drops every cached entry (platform billing policy changed, close-out E3). */
  invalidateAll(): void {
    this.cache.clear();
  }

  private async ref(tenant: TenantRef | string): Promise<TenantRef> {
    if (typeof tenant !== 'string') return tenant;
    const t = await this.prisma.client.tenant.findUnique({
      where: { id: tenant },
      select: { id: true, entitlementVersion: true, timezone: true },
    });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    return t;
  }

  /** Effective entitlements + subscription of a tenant (cached by version). */
  async snapshot(tenant: TenantRef | string, tx?: Tx): Promise<RuntimeSnapshot & { subscriptionActive: boolean }> {
    const t = await this.ref(tenant);
    const c = await this.load(t, tx);
    return { ...c.snapshot, subscriptionActive: this.subscriptionActive(c, t.timezone) };
  }

  async enabledModules(tenant: TenantRef | string): Promise<string[]> {
    const s = await this.snapshot(tenant);
    return s.subscriptionActive ? enabledModules(s.entitlements) : [];
  }

  /**
   * Modules of the subscription, ignoring the organization's own switches (role editor / permission picker / channel
   * calculation: switching a module off in module settings never changes what a role may hold). Empty while the
   * subscription is inactive.
   */
  async subscriptionModules(tenant: TenantRef | string): Promise<string[]> {
    const s = await this.snapshot(tenant);
    return s.subscriptionActive
      ? enabledModules({ ...s.entitlements, modules: s.subscriptionModules ?? s.entitlements.modules })
      : [];
  }

  private subscriptionActive(c: Cached, timezone: string): boolean {
    const sub = c.snapshot.subscription;
    if (!sub || (sub.status !== 'ACTIVE' && sub.status !== 'TRIAL')) return false;
    const lastDay = addDays(dateToDay(sub.endDate), c.policy.graceDays);
    return todayIn(timezone) <= lastDay;
  }

  /**
   * Effective device limit per user (close-out E6, P3-B5; review M10): min(the USER's effective policy
   * `device.maxDevicesPerUser` — organization → role → employee overrides, bounded by policy_fields — and the
   * entitlement `max_devices_per_user` when it is not null / unlimited). Used by device registration and reactivation.
   */
  async maxDevicesPerUser(
    tenant: TenantRef,
    policyLimit: number,
  ): Promise<{ maxDevices: number; policyLimit: number; entitlementLimit: number | null }> {
    const c = await this.load(tenant);
    const v = c.snapshot.entitlements.limits[LIMIT_KEYS.maxDevicesPerUser];
    const entitlementLimit = v === undefined ? null : v;
    return {
      maxDevices: entitlementLimit === null ? policyLimit : Math.min(policyLimit, entitlementLimit),
      policyLimit,
      entitlementLimit,
    };
  }

  /** checkEntitlement(tenant, featureKey) — the reusable service of S04-124. */
  async checkEntitlement(tenant: TenantRef | string, key: string): Promise<EntitlementCheck> {
    const t = await this.ref(tenant);
    const c = await this.load(t);
    const e = c.snapshot.entitlements;
    const kind = key in e.modules ? 'MODULE' : key in e.limits ? 'LIMIT' : key in e.features ? 'FEATURE' : 'UNKNOWN';
    if (!this.subscriptionActive(c, t.timezone)) return { key, kind, allowed: false, code: 'SUBSCRIPTION_EXPIRED' };
    if (kind === 'UNKNOWN') return { key, kind, allowed: false, code: 'ENTITLEMENT_NOT_AVAILABLE' };
    if (kind === 'MODULE')
      return e.modules[key] ? { key, kind, allowed: true } : { key, kind, allowed: false, code: 'MODULE_NOT_ENABLED' };
    if (kind === 'FEATURE')
      return e.features[key]
        ? { key, kind, allowed: true }
        : { key, kind, allowed: false, code: 'FEATURE_NOT_INCLUDED' };
    // null = unlimited (never coerce it to 0); a missing value = not granted (0).
    const limit = key in e.limits ? (e.limits[key] ?? null) : 0;
    return limit === null || limit > 0
      ? { key, kind, allowed: true, limit }
      : { key, kind, allowed: false, limit, code: 'QUOTA_EXCEEDED' };
  }

  /** Throws MODULE_NOT_ENABLED / FEATURE_NOT_INCLUDED / ENTITLEMENT_NOT_AVAILABLE / SUBSCRIPTION_EXPIRED. */
  async assertEnabled(tenant: TenantRef | string, key: string): Promise<void> {
    const r = await this.checkEntitlement(tenant, key);
    if (r.allowed) return;
    const code = r.code ?? 'ENTITLEMENT_NOT_AVAILABLE';
    const messages: Partial<Record<ErrorCode, string>> = {
      MODULE_NOT_ENABLED: 'This module is not enabled for your organization',
      FEATURE_NOT_INCLUDED: 'This feature is not included in your plan',
      SUBSCRIPTION_EXPIRED: 'The subscription of your organization has expired',
      ENTITLEMENT_NOT_AVAILABLE: 'This function is not available for your organization',
    };
    throw new AppError(code, messages[code] ?? 'Not available', { key, upgradeHint: code !== 'SUBSCRIPTION_EXPIRED' });
  }

  /**
   * Throws when `used + adding` would exceed LIMIT `key`: max_users → USER_LIMIT_EXCEEDED, max_hierarchy_levels →
   * HIERARCHY_LIMIT_EXCEEDED, storage_gb → STORAGE_LIMIT_EXCEEDED, anything else → QUOTA_EXCEEDED. details carry the
   * limit, usage and an upgrade hint (I.1 Quotas).
   */
  async assertWithinLimit(tenant: TenantRef | string, key: string, used: number, adding = 1): Promise<void> {
    (await this.limitGuard(tenant, key))(used, adding);
  }

  /**
   * Resolves a limit up front and returns the synchronous check. Use it when the count is taken inside a transaction
   * that serializes on an advisory lock: nothing inside the lock needs a second pooled connection (a lock holder
   * waiting for a connection held by lock waiters would stall the pool).
   */
  async limitGuard(tenant: TenantRef | string, key: string): Promise<(used: number, adding?: number) => void> {
    const r = await this.checkEntitlement(tenant, key);
    if (r.code === 'SUBSCRIPTION_EXPIRED') await this.assertEnabled(tenant, key);
    if (r.kind !== 'LIMIT') throw new AppError('ENTITLEMENT_NOT_AVAILABLE', 'Unknown limit', { key });
    return (used, adding = 1) => this.limitCheck(key, r.limit, used, adding);
  }

  private limitCheck(key: string, limit: number | null | undefined, used: number, adding: number): void {
    const r = { limit };
    if (withinLimit(r.limit, used, adding)) return;
    const code: ErrorCode =
      key === LIMIT_KEYS.maxUsers
        ? 'USER_LIMIT_EXCEEDED'
        : key === LIMIT_KEYS.maxHierarchyLevels
          ? 'HIERARCHY_LIMIT_EXCEEDED'
          : key === LIMIT_KEYS.storageGb
            ? 'STORAGE_LIMIT_EXCEEDED'
            : 'QUOTA_EXCEEDED';
    throw new AppError(code, 'The limit of your plan has been reached', {
      key,
      limit: r.limit,
      used,
      requested: adding,
      upgradeHint: true,
    });
  }
}
