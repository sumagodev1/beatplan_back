import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type {
  AddonCreateRequest,
  AddonUpdateRequest,
  FeatureCreateRequest,
  FeatureUpdateRequest,
  PlanCreateRequest,
  PlanEntitlementInput,
  PlanPriceInput,
  PlanUpdateRequest,
} from '../contracts/billing.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  Addon,
  FeatureCatalogue,
  PlanEntitlement,
  PlanPrice,
  SubscriptionPlan,
} from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementSyncService } from './entitlement-sync.service.js';
import type { EffectiveEntitlements } from './entitlements.js';

const labels = (j: unknown): Record<string, string> =>
  j && typeof j === 'object'
    ? Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};

export function featureRow(f: FeatureCatalogue) {
  return {
    key: f.key,
    kind: f.kind as 'MODULE' | 'LIMIT' | 'FEATURE',
    category: f.category,
    labels: labels(f.labels),
    description: f.description,
    unit: f.unit,
    sortOrder: f.sortOrder,
    isActive: f.isActive,
  };
}

function addonRow(a: Addon) {
  return {
    id: a.id,
    key: a.key,
    name: a.name,
    description: a.description,
    featureKey: a.featureKey,
    kind: a.kind as 'MODULE' | 'LIMIT' | 'FEATURE',
    limitIncrement: a.limitIncrement,
    prices: labels(a.prices),
    currency: a.currency,
    isActive: a.isActive,
  };
}

type PlanWith = SubscriptionPlan & { entitlements: PlanEntitlement[]; prices: PlanPrice[] };

/**
 * Commercial catalogue maintained by Sumago (S04-108, S04-116 "data-driven plan configuration", A2.5 "commercial
 * values are entered by Sumago management"): entitlement keys, plans with entitlements and prices per billing cycle
 * and hierarchy-depth band, add-ons. Every change is audited with a reason.
 */
@Injectable()
export class CatalogueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
    private readonly sync: EntitlementSyncService,
  ) {}

  // ── features ──
  async listFeatures() {
    const rows = await this.prisma.client.featureCatalogue.findMany({
      orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
    });
    return rows.map(featureRow);
  }

  async createFeature(input: z.infer<typeof FeatureCreateRequest>) {
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        const f = await tx.featureCatalogue.create({
          data: {
            key: input.key,
            kind: input.kind,
            category: input.category,
            labels: input.labels,
            description: input.description ?? null,
            unit: input.unit ?? null,
            sortOrder: input.sortOrder,
          },
        });
        await this.audit.record(tx, {
          action: 'platform.feature.created',
          entity: 'feature_catalogue',
          entityId: f.key,
          after: featureRow(f),
          reason: input.reason,
        });
        return featureRow(f);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'A feature with this key already exists');
      throw e;
    }
  }

  async updateFeature(key: string, input: z.infer<typeof FeatureUpdateRequest>) {
    return this.prisma.client.$transaction(async (tx) => {
      const f = await tx.featureCatalogue.findUnique({ where: { key } });
      if (!f) throw new AppError('NOT_FOUND', 'Feature not found');
      const { reason, ...data } = input;
      const updated = await tx.featureCatalogue.update({ where: { key }, data });
      await this.audit.record(tx, {
        action: 'platform.feature.updated',
        entity: 'feature_catalogue',
        entityId: key,
        before: featureRow(f),
        after: featureRow(updated),
        reason,
      });
      return featureRow(updated);
    });
  }

  // ── plans ──
  private async planRows(plans: PlanWith[]) {
    const kinds = new Map(
      (await this.prisma.client.featureCatalogue.findMany({ select: { key: true, kind: true } })).map((f) => [
        f.key,
        f.kind,
      ]),
    );
    const counts = await this.prisma.withPlatform((tx) =>
      tx.tenantSubscription.groupBy({
        by: ['planId'],
        where: { status: { in: ['TRIAL', 'ACTIVE'] } },
        _count: { _all: true },
      }),
    );
    const byPlan = new Map(counts.map((c) => [c.planId, c._count._all]));
    return plans.map((p) => ({
      id: p.id,
      key: p.key,
      name: p.name,
      description: p.description,
      tierOrder: p.tierOrder,
      trialDays: p.trialDays,
      isActive: p.isActive,
      version: p.version,
      entitlements: p.entitlements
        .map((e) => ({
          featureKey: e.featureKey,
          kind: kinds.get(e.featureKey) ?? 'UNKNOWN',
          enabled: e.enabled,
          limitValue: e.limitValue,
        }))
        .sort((a, b) => a.featureKey.localeCompare(b.featureKey)),
      prices: p.prices
        .map((x) => ({
          id: x.id,
          billingCycle: x.billingCycle,
          minLevels: x.minLevels,
          maxLevels: x.maxLevels,
          currency: x.currency,
          amount: x.amount.toFixed(2),
          isActive: x.isActive,
        }))
        .sort((a, b) => a.billingCycle.localeCompare(b.billingCycle) || a.minLevels - b.minLevels),
      activeSubscriptions: byPlan.get(p.id) ?? 0,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    }));
  }

  async listPlans() {
    const plans = await this.prisma.client.subscriptionPlan.findMany({
      include: { entitlements: true, prices: true },
      orderBy: [{ tierOrder: 'asc' }, { key: 'asc' }],
    });
    return this.planRows(plans);
  }

  async getPlan(id: string) {
    const p = await this.prisma.client.subscriptionPlan.findUnique({
      where: { id },
      include: { entitlements: true, prices: true },
    });
    if (!p) throw new AppError('NOT_FOUND', 'Plan not found');
    return (await this.planRows([p]))[0]!;
  }

  private async validateEntitlements(items: z.infer<typeof PlanEntitlementInput>[]) {
    const known = new Map((await this.prisma.client.featureCatalogue.findMany()).map((f) => [f.key, f.kind]));
    const keys = new Set<string>();
    for (const [i, e] of items.entries()) {
      if (!known.has(e.featureKey))
        throw new AppError('VALIDATION_FAILED', 'Unknown feature key', [
          { path: `entitlements.${i}.featureKey`, message: 'unknown' },
        ]);
      if (keys.has(e.featureKey))
        throw new AppError('VALIDATION_FAILED', 'Duplicate feature key', [
          { path: `entitlements.${i}.featureKey`, message: 'duplicate' },
        ]);
      keys.add(e.featureKey);
      if (known.get(e.featureKey) === 'LIMIT' && e.limitValue === undefined)
        throw new AppError('VALIDATION_FAILED', 'LIMIT entitlements need limitValue (null = unlimited)', [
          { path: `entitlements.${i}.limitValue`, message: 'required' },
        ]);
    }
  }

  private validatePrices(prices: z.infer<typeof PlanPriceInput>[]) {
    const seen = new Set<string>();
    for (const [i, p] of prices.entries()) {
      const k = `${p.billingCycle}:${p.minLevels}`;
      if (seen.has(k))
        throw new AppError('VALIDATION_FAILED', 'Duplicate price band', [
          { path: `prices.${i}`, message: 'duplicate' },
        ]);
      seen.add(k);
    }
  }

  private async writeChildren(
    tx: Tx,
    planId: string,
    entitlements?: z.infer<typeof PlanEntitlementInput>[],
    prices?: z.infer<typeof PlanPriceInput>[],
  ) {
    if (entitlements) {
      await tx.planEntitlement.deleteMany({ where: { planId } });
      await tx.planEntitlement.createMany({
        data: entitlements.map((e) => ({
          planId,
          featureKey: e.featureKey,
          enabled: e.enabled,
          limitValue: e.limitValue ?? null,
        })),
      });
    }
    if (prices) {
      await tx.planPrice.deleteMany({ where: { planId } });
      await tx.planPrice.createMany({
        data: prices.map((p) => ({
          planId,
          billingCycle: p.billingCycle,
          minLevels: p.minLevels,
          maxLevels: p.maxLevels ?? null,
          currency: p.currency,
          amount: p.amount,
          isActive: p.isActive,
        })),
      });
    }
  }

  async createPlan(input: z.infer<typeof PlanCreateRequest>) {
    await this.validateEntitlements(input.entitlements);
    this.validatePrices(input.prices);
    try {
      const id = await this.prisma.client.$transaction(async (tx) => {
        const p = await tx.subscriptionPlan.create({
          data: {
            key: input.key,
            name: input.name,
            description: input.description ?? null,
            tierOrder: input.tierOrder,
            trialDays: input.trialDays,
          },
        });
        await this.writeChildren(tx, p.id, input.entitlements, input.prices);
        await this.audit.record(tx, {
          action: 'platform.plan.created',
          entity: 'subscription_plan',
          entityId: p.id,
          after: { key: p.key, entitlements: input.entitlements, prices: input.prices },
          reason: input.reason,
        });
        return p.id;
      });
      return this.getPlan(id);
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'A plan with this key already exists');
      throw e;
    }
  }

  /**
   * Edits a plan. A new entitlement set applies to every organization on the plan at once: each one gets
   * entitlement_history rows, a new entitlement_version and (if anything changed) a config_version bump.
   */
  async updatePlan(id: string, input: z.infer<typeof PlanUpdateRequest>, actorId: string) {
    const plan = await this.prisma.client.subscriptionPlan.findUnique({
      where: { id },
      include: { entitlements: true, prices: true },
    });
    if (!plan) throw new AppError('NOT_FOUND', 'Plan not found');
    if (input.entitlements) await this.validateEntitlements(input.entitlements);
    if (input.prices) this.validatePrices(input.prices);

    const tenantIds = input.entitlements
      ? (
          await this.prisma.withPlatform((tx) =>
            tx.tenantSubscription.findMany({
              where: { planId: id, status: { in: ['TRIAL', 'ACTIVE'] } },
              select: { tenantId: true },
            }),
          )
        ).map((s) => s.tenantId)
      : [];
    const before = new Map<string, EffectiveEntitlements>();
    for (const t of tenantIds) before.set(t, await this.prisma.withTenant(t, (tx) => this.sync.before(tx, t)));

    await this.prisma.client.$transaction(async (tx) => {
      const { reason, entitlements, prices, ...fields } = input;
      await tx.subscriptionPlan.update({
        where: { id },
        data: { ...fields, ...(entitlements || prices ? { version: { increment: 1 } } : {}) },
      });
      await this.writeChildren(tx, id, entitlements, prices);
      await this.audit.record(tx, {
        action: 'platform.plan.updated',
        entity: 'subscription_plan',
        entityId: id,
        before: {
          ...fields,
          entitlements: entitlements ? plan.entitlements : undefined,
          prices: prices ? plan.prices.map((p) => ({ ...p, amount: p.amount.toFixed(2) })) : undefined,
        },
        after: input,
        reason,
        metadata: { affectedTenants: tenantIds.length },
      });
    });
    for (const t of tenantIds) {
      try {
        await this.prisma.withTenant(t, (tx) =>
          this.sync.after(tx, t, before.get(t)!, {
            source: 'PLAN_EDIT',
            reason: input.reason,
            actor: { type: 'PLATFORM_USER', id: actorId },
          }),
        );
      } catch (e) {
        logger.error({ err: e, tenantId: t, planId: id }, 'entitlement sync after plan edit failed');
      }
    }
    return this.getPlan(id);
  }

  // ── add-ons ──
  async listAddons() {
    const rows = await this.prisma.client.addon.findMany({ orderBy: { key: 'asc' } });
    return rows.map(addonRow);
  }

  async createAddon(input: z.infer<typeof AddonCreateRequest>) {
    const f = await this.prisma.client.featureCatalogue.findUnique({ where: { key: input.featureKey } });
    if (!f)
      throw new AppError('VALIDATION_FAILED', 'Unknown feature key', [{ path: 'featureKey', message: 'unknown' }]);
    if (f.kind === 'LIMIT' && !input.limitIncrement)
      throw new AppError('VALIDATION_FAILED', 'LIMIT add-ons need limitIncrement', [
        { path: 'limitIncrement', message: 'required' },
      ]);
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        const a = await tx.addon.create({
          data: {
            key: input.key,
            name: input.name,
            description: input.description ?? null,
            featureKey: input.featureKey,
            kind: f.kind,
            limitIncrement: f.kind === 'LIMIT' ? (input.limitIncrement ?? null) : null,
            prices: input.prices,
            currency: input.currency,
          },
        });
        await this.audit.record(tx, {
          action: 'platform.addon.created',
          entity: 'addon',
          entityId: a.id,
          after: addonRow(a),
          reason: input.reason,
        });
        return addonRow(a);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'An add-on with this key already exists');
      throw e;
    }
  }

  async updateAddon(id: string, input: z.infer<typeof AddonUpdateRequest>) {
    return this.prisma.client.$transaction(async (tx) => {
      const a = await tx.addon.findUnique({ where: { id } });
      if (!a) throw new AppError('NOT_FOUND', 'Add-on not found');
      const { reason, prices, ...fields } = input;
      const updated = await tx.addon.update({
        where: { id },
        data: { ...fields, ...(prices ? { prices: prices } : {}) },
      });
      await this.audit.record(tx, {
        action: 'platform.addon.updated',
        entity: 'addon',
        entityId: id,
        before: addonRow(a),
        after: addonRow(updated),
        reason,
      });
      return addonRow(updated);
    });
  }
}
