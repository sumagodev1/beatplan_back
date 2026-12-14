import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import {
  type AddonAttachRequest,
  BillingPolicy,
  type PaymentRecordRequest,
  type PlanChangeRequest,
  type SubscriptionAssignRequest,
  type SubscriptionExtendRequest,
  type SubscriptionRenewRequest,
  type SubscriptionUpdateRequest,
} from '../contracts/billing.js';
import type { SubscriptionSummary } from '../contracts/tenants.js';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dateToDay, dayToDate, nextPeriod, periodEnd, todayIn, type IsoDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { BillingCycle } from '../generated/prisma/enums.js';
import type { Prisma, Tenant, TenantSubscription } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TenantLifecycleService } from '../tenants/tenant-lifecycle.service.js';
import { loadEntitlements } from './entitlement-loader.js';
import { depthOf, type EntitlementChange, EntitlementSyncService } from './entitlement-sync.service.js';
import { LIMIT_KEYS } from './entitlements.js';
import { BILLING_POLICY_KEY, DEFAULT_BILLING_POLICY } from './entitlement.service.js';
import { PaymentGateway } from './payment-gateway.js';
import { findPrice } from './pricing.js';
import { nextReminderOn } from './reminders.js';
import { loadCurrentSubscription, plansFor, toSubscriptionSummary } from './subscription-view.js';
import { currentUsage, usedFor } from './usage.js';

type Actor = EntitlementChange['actor'];
const actorId = (a: Actor) => (a.type === 'PLATFORM_USER' ? a.id : null);
const lifecycleActor = (a: Actor, job: string) =>
  a.type === 'PLATFORM_USER' ? ({ type: 'PLATFORM_USER', id: a.id } as const) : ({ type: 'SYSTEM', job } as const);

/** Prisma "record to update not found" (an optimistic `where: {id, version}` that matched nothing). */
const isNotFound = (e: unknown) => typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'P2025';

export const versionConflict = () =>
  new AppError(
    'CONFLICT',
    'The subscription was changed at the same time. Reload and retry.',
    { reason: 'VERSION_CONFLICT' },
    { retryable: true },
  );

function subJson(s: TenantSubscription) {
  return {
    planId: s.planId,
    billingCycle: s.billingCycle,
    status: s.status,
    startDate: dateToDay(s.startDate),
    endDate: dateToDay(s.endDate),
    trialEndsOn: s.trialEndsOn ? dateToDay(s.trialEndsOn) : null,
    priceAmount: s.priceAmount?.toFixed(2) ?? null,
    paymentStatus: s.paymentStatus,
    autoRenew: s.autoRenew,
    scheduledPlanId: s.scheduledPlanId,
    scheduledBillingCycle: s.scheduledBillingCycle,
  };
}

/**
 * Tenant subscriptions (S04-108..123, I.1 Plans & billing): assign, upgrade from next cycle (C.1 #7), downgrade with
 * preflight (never deletes data), renew, extend, trial, add-ons, manual payments. Every change: one tenant
 * transaction with subscription_history, entitlement sync (history + version + config bump), platform + tenant audit
 * and an outbox event.
 */
@Injectable()
export class SubscriptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: EntitlementSyncService,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly gateway: PaymentGateway,
    private readonly lifecycle: TenantLifecycleService,
  ) {}

  /**
   * Every subscription write is optimistic (S-M1 / C-M1 / C-L1): it only applies to the version that was read, and
   * bumps it. A concurrent change (another Super Admin, the expiry job) → 409 CONFLICT `VERSION_CONFLICT`.
   */
  private async writeSub(
    tx: Tx,
    sub: Pick<TenantSubscription, 'id' | 'version'>,
    data: Prisma.TenantSubscriptionUpdateInput,
  ): Promise<TenantSubscription> {
    try {
      return await tx.tenantSubscription.update({
        where: { id: sub.id, version: sub.version },
        data: { ...data, version: { increment: 1 } },
      });
    } catch (e) {
      if (isNotFound(e)) throw versionConflict();
      throw e;
    }
  }

  /** Hierarchy depth (price band) the organization would have on `planId` (plan + its add-ons + overrides) — F5. */
  async depthOnPlan(tx: Tx, tenant: Tenant, planId: string): Promise<number> {
    const e = await this.sync.before(tx, tenant.id, { planId });
    return depthOf(e.limits?.[LIMIT_KEYS.maxHierarchyLevels], tenant.maxHierarchyLevels);
  }

  /** Price for a plan + cycle at the depth the organization would have on that plan; 400 when none. */
  private async priceOnPlan(tx: Tx, tenant: Tenant, planId: string, cycle: BillingCycle) {
    const levels = await this.depthOnPlan(tx, tenant, planId);
    const price = await findPrice(tx, planId, cycle, levels);
    if (!price) throw this.noPrice(cycle, levels);
    return { price, levels };
  }

  /**
   * Moves the organization to ACTIVE when its subscription became current again (C-M3 / F2 / F4): TRIAL → ACTIVE on
   * a paid subscription (stamps activated_at; org code locked), EXPIRED → ACTIVE after a renewal / new plan. A
   * SUSPENDED organization stays suspended (a deliberate Super Admin decision).
   */
  private async activateTenantInTx(tx: Tx, tenantId: string, actor: Actor, reason: string, paid: boolean) {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { status: true } });
    if (t.status === 'EXPIRED' || (t.status === 'TRIAL' && paid)) {
      await this.lifecycle.changeStatusInTx(tx, tenantId, t.status, 'ACTIVE', reason, lifecycleActor(actor, 'billing'));
    }
  }

  async billingPolicy(): Promise<BillingPolicy> {
    const row = await this.prisma.client.platformSetting.findUnique({ where: { key: BILLING_POLICY_KEY } });
    const p = BillingPolicy.safeParse(row?.value ?? DEFAULT_BILLING_POLICY);
    return p.success ? p.data : DEFAULT_BILLING_POLICY;
  }

  private async tenant(tenantId: string): Promise<Tenant> {
    const t = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    return t;
  }

  private async summary(tx: Tx, tenant: Tenant, sub: TenantSubscription): Promise<SubscriptionSummary> {
    return toSubscriptionSummary(sub, await plansFor(tx, [sub]), tenant.timezone);
  }

  private async requireCurrent(tx: Tx, tenantId: string) {
    const sub = await tx.tenantSubscription.findFirst({ where: { tenantId, status: { in: ['TRIAL', 'ACTIVE'] } } });
    if (!sub) {
      throw new AppError('INVALID_TRANSITION', 'The organization has no current subscription; assign a plan first', {
        reason: 'NO_CURRENT_SUBSCRIPTION',
      });
    }
    return sub;
  }

  private async requirePlan(key: string) {
    const plan = await this.prisma.client.subscriptionPlan.findUnique({ where: { key } });
    if (!plan || !plan.isActive) {
      throw new AppError('VALIDATION_FAILED', 'Unknown or inactive plan', [{ path: 'planKey', message: 'unknown' }]);
    }
    return plan;
  }

  private async record(
    tx: Tx,
    tenantId: string,
    sub: TenantSubscription,
    action: string,
    before: TenantSubscription | null,
    after: TenantSubscription,
    reason: string | null,
    actor: Actor,
    effective: string,
    extra?: Record<string, unknown>,
  ) {
    await tx.subscriptionHistory.create({
      data: {
        tenantId,
        subscriptionId: sub.id,
        action,
        before: before ? subJson(before) : undefined,
        after: { ...subJson(after), ...(extra ?? {}) },
        reason,
        effectiveDate: dayToDate(effective),
        actorType: actor.type,
        actorPlatformUserId: actorId(actor),
      },
    });
    const pAction = `platform.subscription.${action.toLowerCase()}`;
    await this.platformAudit.record(tx, {
      actorPlatformUserId: actorId(actor),
      action: pAction,
      entity: 'tenant_subscription',
      entityId: sub.id,
      tenantId,
      before: before ? subJson(before) : null,
      after: { ...subJson(after), ...(extra ?? {}) },
      reason,
    });
    await this.audit.record(tx, {
      tenantId,
      action: `subscription.${action.toLowerCase()}`,
      entity: 'tenant_subscription',
      entityId: sub.id,
      before: before ? subJson(before) : null,
      after: subJson(after),
      reason,
      metadata: { platformActorId: actorId(actor), ...(actor.type === 'SYSTEM' ? { system: true } : {}) },
    });
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'subscription',
      aggregateId: sub.id,
      eventType: `subscription.${action.toLowerCase()}`,
      payload: { ...subJson(after), action },
    });
  }

  // ── read ──
  async view(tenantId: string) {
    const tenant = await this.tenant(tenantId);
    const policy = await this.billingPolicy();
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await loadCurrentSubscription(tx, tenantId);
      const addons = sub
        ? await tx.tenantSubscriptionAddon.findMany({
            where: { subscriptionId: sub.id },
            include: { addon: true },
            orderBy: { createdAt: 'asc' },
          })
        : [];
      let next: string | null = null;
      if (sub && (sub.status === 'ACTIVE' || sub.status === 'TRIAL')) {
        const sent = await tx.renewalReminder.findMany({
          where: { subscriptionId: sub.id, periodEnd: sub.endDate },
          select: { daysBefore: true },
        });
        next = nextReminderOn(
          dateToDay(sub.endDate),
          todayIn(tenant.timezone),
          policy.renewalReminderDays,
          new Set(sent.map((s) => s.daysBefore)),
        );
      }
      return {
        current: sub ? await this.summary(tx, tenant, sub) : null,
        addons: addons.map((a) => ({
          id: a.id,
          addonId: a.addonId,
          addonKey: a.addon.key,
          name: a.addon.name,
          featureKey: a.addon.featureKey,
          quantity: a.quantity,
          status: a.status as 'ACTIVE' | 'REMOVED',
          startDate: dateToDay(a.startDate),
          endDate: a.endDate ? dateToDay(a.endDate) : null,
        })),
        reminderDays: policy.renewalReminderDays,
        nextReminderOn: next,
      };
    });
  }

  async history(tenantId: string, page: number, pageSize: number) {
    await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const [rows, total] = await Promise.all([
        tx.subscriptionHistory.findMany({
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        tx.subscriptionHistory.count(),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          subscriptionId: r.subscriptionId,
          action: r.action,
          before: r.before ?? null,
          after: r.after ?? null,
          reason: r.reason,
          effectiveDate: dateToDay(r.effectiveDate),
          actorType: r.actorType,
          actorPlatformUserId: r.actorPlatformUserId,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }

  // ── preflight ──
  /**
   * Downgrade preflight (S04-118..121): evaluates the target (another plan, or the current plan without some add-ons)
   * against current usage. Lists every limit that usage would exceed and every module that would switch off while it
   * holds data. Nothing is ever deleted or deactivated by a downgrade.
   */
  async preflightInTx(tx: Tx, tenantId: string, target: { planId?: string; excludeAddonIds?: string[] }) {
    const [current, next, usage] = await Promise.all([
      loadEntitlements(tx, tenantId),
      loadEntitlements(tx, tenantId, target),
      currentUsage(tx),
    ]);
    const violations: {
      featureKey: string;
      kind: 'MODULE' | 'LIMIT' | 'FEATURE';
      used: number;
      currentLimit: number | null;
      newLimit: number | null;
      affected: string;
    }[] = [];
    for (const [key, newLimit] of Object.entries(next.entitlements.limits)) {
      const used = usedFor(key, usage);
      if (used === null || newLimit === null || used <= newLimit) continue;
      violations.push({
        featureKey: key,
        kind: 'LIMIT',
        used,
        currentLimit: current.entitlements.limits[key] ?? null,
        newLimit,
        affected: `${used - newLimit} over the new limit of ${newLimit} (${key})`,
      });
    }
    const modulesLost = Object.keys(current.entitlements.modules)
      .filter((k) => current.entitlements.modules[k] && !next.entitlements.modules[k])
      .sort();
    const modulesGained = Object.keys(next.entitlements.modules)
      .filter((k) => next.entitlements.modules[k] && !current.entitlements.modules[k])
      .sort();
    for (const key of modulesLost) {
      const records = usage.moduleRecords[key] ?? 0;
      if (records > 0) {
        violations.push({
          featureKey: key,
          kind: 'MODULE',
          used: records,
          currentLimit: null,
          newLimit: null,
          affected: `${records} stored records become read-protected (kept, never deleted)`,
        });
      }
    }
    return { violations, modulesLost, modulesGained, currentPlanId: current.subscription?.planId ?? null };
  }

  async preflight(tenantId: string, planKey: string) {
    await this.tenant(tenantId);
    const plan = await this.requirePlan(planKey);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const r = await this.preflightInTx(tx, tenantId, { planId: plan.id });
      return this.preflightResult(tx, r, plan);
    });
  }

  private async preflightResult(
    tx: Tx,
    r: Awaited<ReturnType<SubscriptionsService['preflightInTx']>>,
    plan: { key: string; tierOrder: number },
  ) {
    const from = r.currentPlanId
      ? await tx.subscriptionPlan.findUnique({ where: { id: r.currentPlanId }, select: { key: true, tierOrder: true } })
      : null;
    const direction: 'UPGRADE' | 'DOWNGRADE' | 'SAME_TIER' = !from
      ? 'UPGRADE'
      : plan.tierOrder > from.tierOrder
        ? 'UPGRADE'
        : plan.tierOrder < from.tierOrder
          ? 'DOWNGRADE'
          : 'SAME_TIER';
    return {
      fromPlanKey: from?.key ?? null,
      toPlanKey: plan.key,
      direction,
      ok: r.violations.length === 0,
      violations: r.violations,
      modulesLost: r.modulesLost,
      modulesGained: r.modulesGained,
      dataDeleted: false as const,
    };
  }

  // ── changes ──
  /** Assigns a plan to an organization without a current subscription (after expiry / cancellation). */
  async assign(tenantId: string, input: z.infer<typeof SubscriptionAssignRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    const plan = await this.requirePlan(input.planKey);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const existing = await tx.tenantSubscription.findFirst({
        where: { tenantId, status: { in: ['TRIAL', 'ACTIVE'] } },
      });
      if (existing) {
        throw new AppError('CONFLICT', 'The organization already has a current subscription; change its plan instead', {
          reason: 'CURRENT_SUBSCRIPTION_EXISTS',
        });
      }
      const before = await this.sync.before(tx, tenantId);
      const start = input.startDate ?? todayIn(tenant.timezone);
      const days = input.trialDays ?? plan.trialDays;
      const end = input.trial ? addDays(start, Math.max(1, days) - 1) : periodEnd(start, input.billingCycle);
      // The price band is the depth the organization will have ON THIS PLAN (F5); a trial must be convertible later.
      const { price: found, levels } = await this.priceOnPlan(tx, tenant, plan.id, input.billingCycle);
      const price = input.trial ? null : found;
      const sub = await tx.tenantSubscription.create({
        data: {
          tenantId,
          planId: plan.id,
          billingCycle: input.billingCycle,
          status: input.trial ? 'TRIAL' : 'ACTIVE',
          startDate: dayToDate(start),
          endDate: dayToDate(end),
          trialEndsOn: input.trial ? dayToDate(end) : null,
          priceAmount: price?.amount ?? null,
          currency: found.currency,
          levelsBand: levels,
          paymentStatus: input.trial ? 'NOT_REQUIRED' : 'PENDING',
          createdBy: actorId(actor),
        },
      });
      await this.record(tx, tenantId, sub, 'ASSIGNED', null, sub, input.reason, actor, start);
      await this.sync.after(tx, tenantId, before, {
        source: 'SUBSCRIPTION',
        reason: input.reason,
        actor,
        forceConfigBump: true,
      });
      await this.activateTenantInTx(tx, tenantId, actor, input.reason, !input.trial);
      return this.summary(tx, tenant, sub);
    });
  }

  private noPrice(cycle: BillingCycle, levels: number) {
    return new AppError('VALIDATION_FAILED', 'No active price for this plan, billing cycle and hierarchy depth', [
      { path: 'billingCycle', message: `no price for ${cycle} / ${levels} levels` },
    ]);
  }

  /**
   * Upgrade / downgrade. Default effective = NEXT_CYCLE (C.1 #7: the organization moves to the new tier from the next
   * billing cycle); IMMEDIATE (or a TRIAL) applies the entitlements now. A downgrade whose preflight finds violations
   * is refused with QUOTA_EXCEEDED (details.preflight) unless force + remediationPlan are given (S04-121).
   */
  async changePlan(tenantId: string, input: z.infer<typeof PlanChangeRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    const plan = await this.requirePlan(input.planKey);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await this.requireCurrent(tx, tenantId);
      const cycle = input.billingCycle ?? sub.billingCycle;
      if (plan.id === sub.planId && cycle === sub.billingCycle) {
        throw new AppError('VALIDATION_FAILED', 'The organization is already on this plan and billing cycle', [
          { path: 'planKey', message: 'unchanged' },
        ]);
      }
      const pre = await this.preflightResult(tx, await this.preflightInTx(tx, tenantId, { planId: plan.id }), plan);
      if (!pre.ok && !input.force) {
        throw new AppError(
          'QUOTA_EXCEEDED',
          'The new plan is below current usage; fix the items or force with a remediation plan',
          {
            preflight: pre,
          },
        );
      }
      const immediate = input.effective === 'IMMEDIATE' || sub.status === 'TRIAL';
      // C-H3: an immediate change keeps the current period, so its cycle cannot change mid-period (a TRIAL has no
      // priced period and may change both).
      if (immediate && sub.status !== 'TRIAL' && cycle !== sub.billingCycle) {
        throw new AppError('VALIDATION_FAILED', 'A billing-cycle change applies from the next cycle', [
          { path: 'billingCycle', message: 'use effective NEXT_CYCLE to change the billing cycle' },
        ]);
      }
      // Priced up front (C-H3 / C-M9 / F6): the new plan must have a price for the cycle and the depth band the
      // organization will have on it — otherwise the change (or the renewal that applies it) could never be billed.
      const { price, levels } = await this.priceOnPlan(tx, tenant, plan.id, cycle);
      const today = todayIn(tenant.timezone);
      const extra = {
        direction: pre.direction,
        toPlanKey: plan.key,
        forced: input.force && !pre.ok,
        ...(input.remediationPlan ? { remediationPlan: input.remediationPlan } : {}),
      };
      let updated: TenantSubscription;
      if (immediate) {
        const before = await this.sync.before(tx, tenantId);
        updated = await this.writeSub(tx, sub, {
          planId: plan.id,
          billingCycle: cycle,
          scheduledPlanId: null,
          scheduledBillingCycle: null,
          // The current period is re-priced from the catalogue (a TRIAL stays unpriced).
          ...(sub.status === 'TRIAL'
            ? { levelsBand: levels }
            : { priceAmount: price.amount, currency: price.currency, levelsBand: levels }),
        });
        await this.record(tx, tenantId, updated, 'PLAN_CHANGED', sub, updated, input.reason, actor, today, extra);
        await this.sync.after(tx, tenantId, before, { source: 'PLAN_CHANGE', reason: input.reason, actor });
      } else {
        updated = await this.writeSub(tx, sub, { scheduledPlanId: plan.id, scheduledBillingCycle: cycle });
        await this.record(
          tx,
          tenantId,
          updated,
          'PLAN_CHANGE_SCHEDULED',
          sub,
          updated,
          input.reason,
          actor,
          addDays(dateToDay(sub.endDate), 1),
          extra,
        );
        await tx.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
      }
      if (extra.forced) {
        await this.platformAudit.record(tx, {
          actorPlatformUserId: actorId(actor),
          action: 'platform.subscription.downgrade_forced',
          entity: 'tenant_subscription',
          entityId: sub.id,
          tenantId,
          after: { preflight: pre, remediationPlan: input.remediationPlan },
          reason: input.reason,
        });
      }
      return {
        preflight: pre,
        subscription: await this.summary(tx, tenant, updated),
        applied: immediate ? ('IMMEDIATE' as const) : ('SCHEDULED' as const),
      };
    });
  }

  async cancelScheduledChange(tenantId: string, reason: string, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await this.requireCurrent(tx, tenantId);
      if (!sub.scheduledPlanId) throw new AppError('INVALID_TRANSITION', 'No plan change is scheduled');
      const updated = await this.writeSub(tx, sub, { scheduledPlanId: null, scheduledBillingCycle: null });
      await this.record(
        tx,
        tenantId,
        updated,
        'PLAN_CHANGE_CANCELLED',
        sub,
        updated,
        reason,
        actor,
        todayIn(tenant.timezone),
      );
      return this.summary(tx, tenant, updated);
    });
  }

  /**
   * Starts the next period (manual renewal or the expiry job's auto-renewal): the scheduled plan / cycle applies, the
   * price is taken from the catalogue for the depth band the organization has ON THAT PLAN (F5), payment becomes
   * PENDING. An ACTIVE / TRIAL subscription always continues at end + 1 keeping its anniversary day, rolled forward
   * until the period contains `asOf` (F10 / F11 / C-M2 — grace days are not free, a late run leaves no gap). A TRIAL
   * converts to a paid subscription. An EXPIRED / CANCELLED subscription restarts on `asOf`. `asOf` = the job's
   * business date (default: today in the organization's time zone).
   */
  async rolloverInTx(
    tx: Tx,
    tenant: Tenant,
    sub: TenantSubscription,
    actor: Actor,
    reason: string,
    opts: { cycle?: BillingCycle; asOf?: IsoDay } = {},
  ) {
    const before = await this.sync.before(tx, tenant.id);
    const planId = sub.scheduledPlanId ?? sub.planId;
    const cycle = opts.cycle ?? sub.scheduledBillingCycle ?? sub.billingCycle;
    const asOf = opts.asOf ?? todayIn(tenant.timezone);
    const restart = sub.status === 'EXPIRED' || sub.status === 'CANCELLED';
    const period = restart
      ? { start: asOf, end: periodEnd(asOf, cycle) }
      : nextPeriod(dateToDay(sub.startDate), dateToDay(sub.endDate), cycle, asOf);
    const levels = planId === sub.planId ? tenant.maxHierarchyLevels : await this.depthOnPlan(tx, tenant, planId);
    const price = await findPrice(tx, planId, cycle, levels);
    if (!price) throw this.noPrice(cycle, levels);
    const updated = await this.writeSub(tx, sub, {
      status: 'ACTIVE',
      planId,
      billingCycle: cycle,
      startDate: dayToDate(period.start),
      endDate: dayToDate(period.end),
      trialEndsOn: sub.status === 'TRIAL' ? sub.trialEndsOn : null,
      priceAmount: price.amount,
      currency: price.currency,
      levelsBand: levels,
      paymentStatus: 'PENDING',
      scheduledPlanId: null,
      scheduledBillingCycle: null,
    });
    await this.record(
      tx,
      tenant.id,
      updated,
      sub.status === 'TRIAL' ? 'CONVERTED' : 'RENEWED',
      sub,
      updated,
      reason,
      actor,
      period.start,
    );
    await this.sync.after(tx, tenant.id, before, { source: 'RENEWAL', reason, actor, forceConfigBump: true });
    return updated;
  }

  /** Ends a subscription that reached its end date without renewal (expiry job). Data is never deleted. */
  async expireInTx(tx: Tx, tenant: Tenant, sub: TenantSubscription, actor: Actor, reason: string) {
    const before = await this.sync.before(tx, tenant.id);
    const updated = await this.writeSub(tx, sub, {
      status: 'EXPIRED',
      paymentStatus: sub.paymentStatus === 'PENDING' ? 'OVERDUE' : sub.paymentStatus,
    });
    await this.record(
      tx,
      tenant.id,
      updated,
      'EXPIRED',
      sub,
      updated,
      reason,
      actor,
      addDays(dateToDay(sub.endDate), 1),
    );
    await this.sync.after(tx, tenant.id, before, { source: 'EXPIRY', reason, actor, forceConfigBump: true });
    return updated;
  }

  async renew(tenantId: string, input: z.infer<typeof SubscriptionRenewRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await loadCurrentSubscription(tx, tenantId);
      if (!sub) throw new AppError('INVALID_TRANSITION', 'No subscription to renew; assign a plan first');
      if (sub.status === 'EXPIRED' || sub.status === 'CANCELLED') {
        const other = await tx.tenantSubscription.findFirst({
          where: { tenantId, status: { in: ['TRIAL', 'ACTIVE'] } },
        });
        if (other) throw new AppError('CONFLICT', 'The organization already has a current subscription');
      }
      const updated = await this.rolloverInTx(tx, tenant, sub, actor, input.reason, { cycle: input.billingCycle });
      // Trial conversion / restart after expiry moves the organization to ACTIVE in the same transaction (F2 / F4).
      await this.activateTenantInTx(tx, tenantId, actor, input.reason, true);
      return this.summary(tx, tenant, updated);
    });
  }

  /** Extends the current period / trial to a later end date (S04-111). */
  async extend(tenantId: string, input: z.infer<typeof SubscriptionExtendRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await this.requireCurrent(tx, tenantId);
      if (input.endDate <= dateToDay(sub.endDate)) {
        throw new AppError('VALIDATION_FAILED', 'The new end date must be after the current end date', [
          { path: 'endDate', message: `after ${dateToDay(sub.endDate)}` },
        ]);
      }
      const before = await this.sync.before(tx, tenantId);
      const updated = await this.writeSub(tx, sub, {
        endDate: dayToDate(input.endDate),
        ...(sub.status === 'TRIAL' ? { trialEndsOn: dayToDate(input.endDate) } : {}),
      });
      await this.record(tx, tenantId, updated, 'EXTENDED', sub, updated, input.reason, actor, todayIn(tenant.timezone));
      // A lapsed subscription may become active again → entitlement version + config bump (Da).
      await this.sync.after(tx, tenantId, before, {
        source: 'SUBSCRIPTION',
        reason: input.reason,
        actor,
        forceConfigBump: true,
      });
      return this.summary(tx, tenant, updated);
    });
  }

  async update(tenantId: string, input: z.infer<typeof SubscriptionUpdateRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await this.requireCurrent(tx, tenantId);
      const updated = await this.writeSub(tx, sub, {
        ...(input.autoRenew !== undefined ? { autoRenew: input.autoRenew } : {}),
        ...(input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}),
      });
      await this.record(tx, tenantId, updated, 'UPDATED', sub, updated, input.reason, actor, todayIn(tenant.timezone));
      return this.summary(tx, tenant, updated);
    });
  }

  // ── add-ons ──
  async attachAddon(tenantId: string, input: z.infer<typeof AddonAttachRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    const addon = await this.prisma.client.addon.findUnique({ where: { key: input.addonKey } });
    if (!addon || !addon.isActive) {
      throw new AppError('VALIDATION_FAILED', 'Unknown or inactive add-on', [{ path: 'addonKey', message: 'unknown' }]);
    }
    await this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await this.requireCurrent(tx, tenantId);
      const before = await this.sync.before(tx, tenantId);
      const today = todayIn(tenant.timezone);
      // Atomic upsert (C-L2): one ACTIVE row per (subscription, add-on) — partial unique index — and the quantity is
      // added in SQL, so two concurrent attaches never create two rows or lose an increment.
      const [row] = await tx.$queryRaw<{ id: string; quantity: number }[]>`
        INSERT INTO tenant_subscription_addons
          (id, tenant_id, subscription_id, addon_id, quantity, status, start_date, reason, created_by, created_at, updated_at)
        VALUES (gen_random_uuid(), ${tenantId}::uuid, ${sub.id}::uuid, ${addon.id}::uuid, ${input.quantity}, 'ACTIVE',
                ${dayToDate(today)}::date, ${input.reason}, ${actorId(actor)}::uuid, now(), now())
        ON CONFLICT (subscription_id, addon_id) WHERE status = 'ACTIVE'
        DO UPDATE SET quantity = tenant_subscription_addons.quantity + EXCLUDED.quantity, updated_at = now()
        RETURNING id, quantity`;
      const after = await this.writeSub(tx, sub, {});
      await this.record(tx, tenantId, after, 'ADDON_ADDED', sub, after, input.reason, actor, today, {
        addonKey: addon.key,
        quantity: row?.quantity ?? input.quantity,
      });
      await this.sync.after(tx, tenantId, before, { source: 'ADDON', reason: input.reason, actor });
    });
    return this.view(tenantId);
  }

  async removeAddon(tenantId: string, rowId: string, input: { reason: string; force?: boolean }, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    await this.prisma.withTenant(tenantId, async (tx) => {
      const row = await tx.tenantSubscriptionAddon.findFirst({ where: { id: rowId }, include: { addon: true } });
      if (!row) throw new AppError('NOT_FOUND', 'Add-on not found on this subscription');
      if (row.status !== 'ACTIVE') throw new AppError('INVALID_TRANSITION', 'Add-on already removed');
      const pre = await this.preflightInTx(tx, tenantId, { excludeAddonIds: [row.id] });
      if (pre.violations.length && !input.force) {
        throw new AppError('QUOTA_EXCEEDED', 'Removing this add-on would put usage over the limit', {
          preflight: { ...pre, ok: false, dataDeleted: false },
        });
      }
      const sub = await tx.tenantSubscription.findFirstOrThrow({ where: { id: row.subscriptionId } });
      const before = await this.sync.before(tx, tenantId);
      const today = todayIn(tenant.timezone);
      const removed = await tx.tenantSubscriptionAddon.updateMany({
        where: { id: row.id, status: 'ACTIVE' },
        data: { status: 'REMOVED', endDate: dayToDate(today) },
      });
      if (removed.count !== 1) throw new AppError('INVALID_TRANSITION', 'Add-on already removed');
      const after = await this.writeSub(tx, sub, {});
      await this.record(tx, tenantId, after, 'ADDON_REMOVED', sub, after, input.reason, actor, today, {
        addonKey: row.addon.key,
      });
      await this.sync.after(tx, tenantId, before, { source: 'ADDON', reason: input.reason, actor });
    });
    return this.view(tenantId);
  }

  // ── manual payments ──
  /**
   * Records a manual payment (append-only). D5: amount > 0, periodStart ≤ periodEnd (schema), paidOn not in the
   * future (organization day), currency = the subscription's currency. `markPaid` sets PAID only once the payments of
   * the current period add up to its price; a partial payment keeps PENDING / OVERDUE (no PARTIAL status).
   */
  async recordPayment(tenantId: string, input: z.infer<typeof PaymentRecordRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await loadCurrentSubscription(tx, tenantId);
      if (!sub) throw new AppError('INVALID_TRANSITION', 'No subscription to pay for');
      const today = todayIn(tenant.timezone);
      const issues: { path: string; message: string }[] = [];
      if (input.paidOn > today) issues.push({ path: 'paidOn', message: `must not be after ${today}` });
      if (input.currency !== sub.currency) issues.push({ path: 'currency', message: `must be ${sub.currency}` });
      const periodStart = input.periodStart ?? dateToDay(sub.startDate);
      const periodEndDay = input.periodEnd ?? dateToDay(sub.endDate);
      if (periodStart > periodEndDay) issues.push({ path: 'periodEnd', message: 'must not be before periodStart' });
      if (issues.length) throw new AppError('VALIDATION_FAILED', 'Invalid payment', issues);

      const g = await this.gateway.record({
        tenantId,
        subscriptionId: sub.id,
        amount: input.amount,
        currency: input.currency,
      });
      const p = await tx.subscriptionPayment.create({
        data: {
          tenantId,
          subscriptionId: sub.id,
          amount: input.amount,
          currency: input.currency,
          paidOn: dayToDate(input.paidOn),
          method: input.method,
          reference: input.reference ?? null,
          notes: input.notes ?? null,
          periodStart: dayToDate(periodStart),
          periodEnd: dayToDate(periodEndDay),
          gateway: g.gateway,
          gatewayRef: g.gatewayRef,
          recordedBy: actorId(actor),
        },
      });
      const sum = await tx.subscriptionPayment.aggregate({
        where: { subscriptionId: sub.id, periodStart: sub.startDate, periodEnd: sub.endDate },
        _sum: { amount: true },
      });
      const paid = sum._sum.amount;
      const forCurrentPeriod = periodStart === dateToDay(sub.startDate) && periodEndDay === dateToDay(sub.endDate);
      const covered = sub.priceAmount === null || (paid !== null && paid.greaterThanOrEqualTo(sub.priceAmount));
      let after = sub;
      if (input.markPaid && forCurrentPeriod && covered && sub.paymentStatus !== 'PAID') {
        after = await this.writeSub(tx, sub, { paymentStatus: 'PAID' });
      }
      await this.record(tx, tenantId, after, 'PAYMENT_RECORDED', sub, after, input.reason, actor, input.paidOn, {
        paymentId: p.id,
        amount: input.amount,
        currency: input.currency,
        method: input.method,
        paidForPeriod: paid?.toFixed(2) ?? '0.00',
      });
      return {
        ...paymentRow(p),
        paidForPeriod: paid?.toFixed(2) ?? '0.00',
        priceAmount: sub.priceAmount?.toFixed(2) ?? null,
        paymentStatus: after.paymentStatus,
      };
    });
  }

  async payments(tenantId: string, page: number, pageSize: number) {
    await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const [rows, total] = await Promise.all([
        tx.subscriptionPayment.findMany({
          orderBy: [{ paidOn: 'desc' }, { createdAt: 'desc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        tx.subscriptionPayment.count(),
      ]);
      return { total, items: rows.map(paymentRow) };
    });
  }
}

function paymentRow(p: {
  id: string;
  subscriptionId: string;
  amount: { toFixed(n: number): string };
  currency: string;
  paidOn: Date;
  method: string;
  reference: string | null;
  notes: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  gateway: string;
  recordedBy: string | null;
  createdAt: Date;
}) {
  return {
    id: p.id,
    subscriptionId: p.subscriptionId,
    amount: p.amount.toFixed(2),
    currency: p.currency,
    paidOn: dateToDay(p.paidOn),
    method: p.method,
    reference: p.reference,
    notes: p.notes,
    periodStart: p.periodStart ? dateToDay(p.periodStart) : null,
    periodEnd: p.periodEnd ? dateToDay(p.periodEnd) : null,
    gateway: p.gateway,
    recordedBy: p.recordedBy,
    createdAt: p.createdAt.toISOString(),
  };
}
