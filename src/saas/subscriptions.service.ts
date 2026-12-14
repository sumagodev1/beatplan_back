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
import { addDays, dateToDay, dayToDate, daysBetween, periodEnd, todayIn } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { BillingCycle } from '../generated/prisma/enums.js';
import type { Tenant, TenantSubscription } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { loadEntitlements } from './entitlement-loader.js';
import { type EntitlementChange, EntitlementSyncService } from './entitlement-sync.service.js';
import { BILLING_POLICY_KEY, DEFAULT_BILLING_POLICY } from './entitlement.service.js';
import { PaymentGateway } from './payment-gateway.js';
import { findPrice } from './pricing.js';
import { nextReminderOn } from './reminders.js';
import { loadCurrentSubscription, plansFor, toSubscriptionSummary } from './subscription-view.js';
import { currentUsage, usedFor } from './usage.js';

type Actor = EntitlementChange['actor'];
const actorId = (a: Actor) => (a.type === 'PLATFORM_USER' ? a.id : null);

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
  ) {}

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
      const price = input.trial ? null : await findPrice(tx, plan.id, input.billingCycle, tenant.maxHierarchyLevels);
      if (!input.trial && !price) throw this.noPrice(input.billingCycle, tenant.maxHierarchyLevels);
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
          currency: price?.currency ?? 'INR',
          levelsBand: tenant.maxHierarchyLevels,
          paymentStatus: input.trial ? 'NOT_REQUIRED' : 'PENDING',
          createdBy: actorId(actor),
        },
      });
      await this.record(tx, tenantId, sub, 'ASSIGNED', null, sub, input.reason, actor, start);
      await this.sync.after(tx, tenantId, before, { source: 'SUBSCRIPTION', reason: input.reason, actor });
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
        updated = await tx.tenantSubscription.update({
          where: { id: sub.id },
          data: {
            planId: plan.id,
            billingCycle: cycle,
            scheduledPlanId: null,
            scheduledBillingCycle: null,
            version: { increment: 1 },
          },
        });
        await this.record(tx, tenantId, updated, 'PLAN_CHANGED', sub, updated, input.reason, actor, today, extra);
        await this.sync.after(tx, tenantId, before, { source: 'PLAN_CHANGE', reason: input.reason, actor });
      } else {
        updated = await tx.tenantSubscription.update({
          where: { id: sub.id },
          data: { scheduledPlanId: plan.id, scheduledBillingCycle: cycle, version: { increment: 1 } },
        });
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
      const updated = await tx.tenantSubscription.update({
        where: { id: sub.id },
        data: { scheduledPlanId: null, scheduledBillingCycle: null, version: { increment: 1 } },
      });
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
   * price is taken from the catalogue for the organization's depth band, payment becomes PENDING. A TRIAL converts to
   * a paid subscription. An EXPIRED subscription restarts today.
   */
  async rolloverInTx(
    tx: Tx,
    tenant: Tenant,
    sub: TenantSubscription,
    actor: Actor,
    reason: string,
    cycleOverride?: BillingCycle,
  ) {
    const before = await this.sync.before(tx, tenant.id);
    const planId = sub.scheduledPlanId ?? sub.planId;
    const cycle = cycleOverride ?? sub.scheduledBillingCycle ?? sub.billingCycle;
    const today = todayIn(tenant.timezone);
    const end = dateToDay(sub.endDate);
    const start =
      sub.status === 'EXPIRED' || sub.status === 'CANCELLED' || daysBetween(end, today) > 1 ? today : addDays(end, 1);
    const price = await findPrice(tx, planId, cycle, tenant.maxHierarchyLevels);
    if (!price) throw this.noPrice(cycle, tenant.maxHierarchyLevels);
    const updated = await tx.tenantSubscription.update({
      where: { id: sub.id },
      data: {
        status: 'ACTIVE',
        planId,
        billingCycle: cycle,
        startDate: dayToDate(start),
        endDate: dayToDate(periodEnd(start, cycle)),
        trialEndsOn: sub.status === 'TRIAL' ? sub.trialEndsOn : null,
        priceAmount: price.amount,
        currency: price.currency,
        levelsBand: tenant.maxHierarchyLevels,
        paymentStatus: 'PENDING',
        scheduledPlanId: null,
        scheduledBillingCycle: null,
        version: { increment: 1 },
      },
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
      start,
    );
    await this.sync.after(tx, tenant.id, before, { source: 'RENEWAL', reason, actor });
    return updated;
  }

  /** Ends a subscription that reached its end date without renewal (expiry job). Data is never deleted. */
  async expireInTx(tx: Tx, tenant: Tenant, sub: TenantSubscription, actor: Actor, reason: string) {
    const before = await this.sync.before(tx, tenant.id);
    const updated = await tx.tenantSubscription.update({
      where: { id: sub.id },
      data: {
        status: 'EXPIRED',
        paymentStatus: sub.paymentStatus === 'PENDING' ? 'OVERDUE' : sub.paymentStatus,
        version: { increment: 1 },
      },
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
    await this.sync.after(tx, tenant.id, before, { source: 'EXPIRY', reason, actor });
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
      const updated = await this.rolloverInTx(tx, tenant, sub, actor, input.reason, input.billingCycle);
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
      const updated = await tx.tenantSubscription.update({
        where: { id: sub.id },
        data: {
          endDate: dayToDate(input.endDate),
          ...(sub.status === 'TRIAL' ? { trialEndsOn: dayToDate(input.endDate) } : {}),
          version: { increment: 1 },
        },
      });
      await this.record(tx, tenantId, updated, 'EXTENDED', sub, updated, input.reason, actor, todayIn(tenant.timezone));
      await tx.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
      return this.summary(tx, tenant, updated);
    });
  }

  async update(tenantId: string, input: z.infer<typeof SubscriptionUpdateRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await this.requireCurrent(tx, tenantId);
      const updated = await tx.tenantSubscription.update({
        where: { id: sub.id },
        data: {
          ...(input.autoRenew !== undefined ? { autoRenew: input.autoRenew } : {}),
          ...(input.paymentStatus ? { paymentStatus: input.paymentStatus } : {}),
          version: { increment: 1 },
        },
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
      const existing = await tx.tenantSubscriptionAddon.findFirst({
        where: { subscriptionId: sub.id, addonId: addon.id, status: 'ACTIVE' },
      });
      const row = existing
        ? await tx.tenantSubscriptionAddon.update({
            where: { id: existing.id },
            data: { quantity: existing.quantity + input.quantity },
          })
        : await tx.tenantSubscriptionAddon.create({
            data: {
              tenantId,
              subscriptionId: sub.id,
              addonId: addon.id,
              quantity: input.quantity,
              startDate: dayToDate(today),
              reason: input.reason,
              createdBy: actorId(actor),
            },
          });
      await this.record(tx, tenantId, sub, 'ADDON_ADDED', null, sub, input.reason, actor, today, {
        addonKey: addon.key,
        quantity: row.quantity,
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
      await tx.tenantSubscriptionAddon.update({
        where: { id: row.id },
        data: { status: 'REMOVED', endDate: dayToDate(today) },
      });
      await this.record(tx, tenantId, sub, 'ADDON_REMOVED', null, sub, input.reason, actor, today, {
        addonKey: row.addon.key,
      });
      await this.sync.after(tx, tenantId, before, { source: 'ADDON', reason: input.reason, actor });
    });
    return this.view(tenantId);
  }

  // ── manual payments ──
  async recordPayment(tenantId: string, input: z.infer<typeof PaymentRecordRequest>, actor: Actor) {
    await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await loadCurrentSubscription(tx, tenantId);
      if (!sub) throw new AppError('INVALID_TRANSITION', 'No subscription to pay for');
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
          periodStart: dayToDate(input.periodStart ?? dateToDay(sub.startDate)),
          periodEnd: dayToDate(input.periodEnd ?? dateToDay(sub.endDate)),
          gateway: g.gateway,
          gatewayRef: g.gatewayRef,
          recordedBy: actorId(actor),
        },
      });
      let after = sub;
      if (input.markPaid && sub.paymentStatus !== 'PAID') {
        after = await tx.tenantSubscription.update({
          where: { id: sub.id },
          data: { paymentStatus: 'PAID', version: { increment: 1 } },
        });
      }
      await this.record(tx, tenantId, after, 'PAYMENT_RECORDED', sub, after, input.reason, actor, input.paidOn, {
        paymentId: p.id,
        amount: input.amount,
        currency: input.currency,
        method: input.method,
      });
      return paymentRow(p);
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
