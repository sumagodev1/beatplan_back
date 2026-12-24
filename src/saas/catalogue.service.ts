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
import { BILLING_POLICY_KEY, trialDaysOf } from './billing-policy.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  Addon,
  FeatureCatalogue,
  PlanEntitlement,
  PlanPrice,
  SubscriptionPlan,
} from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, scopeTxToTenant, type Tx } from '../prisma/prisma.service.js';
import { loadCurrentSubscription } from './subscription-view.js';
import { depthOf, type EntitlementChange, EntitlementSyncService } from './entitlement-sync.service.js';
import { type EffectiveEntitlements, LIMIT_KEYS } from './entitlements.js';
import { findPrice } from './pricing.js';
import { currentUsage, shownUsed, usedFor } from './usage.js';

type CatalogueChange = {
  /** Catalogue writes (platform tables) */
  apply: (tx: Tx) => Promise<void>;
  source: EntitlementChange['source'];
  reason: string;
  actorId: string | null;
  /** Plan edits: refuse limits lowered below an organization's usage unless forced (409 QUOTA_EXCEEDED) */
  preflight?: { force: boolean };
  /** Plan price edits: every organization on / scheduled to the plan must still have a price (400) */
  priceCheckPlanId?: string;
};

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

  /**
   * Edits a catalogue key. (De)activating it changes the effective entitlements of every organization (inactive keys
   * are ignored by the resolver), so every organization with a current subscription gets entitlement history, a new
   * entitlement_version and a config bump in the SAME transaction (S-M6 / F7).
   */
  async updateFeature(key: string, input: z.infer<typeof FeatureUpdateRequest>, actorId: string | null = null) {
    const f = await this.prisma.client.featureCatalogue.findUnique({ where: { key } });
    if (!f) throw new AppError('NOT_FOUND', 'Feature not found');
    const { reason, ...data } = input;
    const affectsEntitlements = input.isActive !== undefined && input.isActive !== f.isActive;
    const tenantIds = affectsEntitlements ? await this.tenantsWithCurrentSubscription() : [];
    let updated: FeatureCatalogue = f;
    await this.changeCatalogue(tenantIds, {
      source: 'PLAN_EDIT',
      reason,
      actorId,
      apply: async (tx) => {
        updated = await tx.featureCatalogue.update({ where: { key }, data });
        await this.audit.record(tx, {
          actorPlatformUserId: actorId,
          action: 'platform.feature.updated',
          entity: 'feature_catalogue',
          entityId: key,
          before: featureRow(f),
          after: featureRow(updated),
          reason,
          metadata: { affectedTenants: tenantIds.length },
        });
      },
    });
    return featureRow(updated);
  }

  private async tenantsWithCurrentSubscription(where: { planId?: string } = {}) {
    const rows = await this.prisma.withPlatform((tx) =>
      tx.tenantSubscription.findMany({
        where: {
          status: { in: ['TRIAL', 'ACTIVE'] },
          ...(where.planId ? { OR: [{ planId: where.planId }, { scheduledPlanId: where.planId }] } : {}),
        },
        select: { tenantId: true },
      }),
    );
    return [...new Set(rows.map((r) => r.tenantId))];
  }

  /**
   * One transaction for a catalogue change and its effect on every affected organization (S-M6 / C-M5 / F7 / F8):
   * effective entitlements of each organization before → catalogue write → (preflight / price check) → entitlement
   * history + entitlement_version + config bump per organization. Nothing is left half-applied: a failure (or a
   * refused preflight) rolls the catalogue change back too.
   */
  private async changeCatalogue(tenantIds: string[], change: CatalogueChange) {
    await this.prisma.client.$transaction(
      async (tx) => {
        const before = new Map<string, EffectiveEntitlements>();
        for (const t of tenantIds) {
          await scopeTxToTenant(tx, t);
          before.set(t, await this.sync.before(tx, t));
        }
        await change.apply(tx);
        const refused: { tenantId: string; code: string; violations: unknown[] }[] = [];
        const noPrice: { path: string; message: string }[] = [];
        for (const t of tenantIds) {
          await scopeTxToTenant(tx, t);
          if (change.preflight) {
            const v = await this.limitViolations(tx, before.get(t)!, await this.sync.before(tx, t));
            if (v.length) {
              const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: t }, select: { code: true } });
              refused.push({ tenantId: t, code: tenant.code, violations: v });
            }
          }
          if (change.priceCheckPlanId) noPrice.push(...(await this.missingPrices(tx, t, change.priceCheckPlanId)));
        }
        if (noPrice.length) {
          throw new AppError('VALIDATION_FAILED', 'Organizations on this plan would have no price', noPrice);
        }
        if (refused.length && !change.preflight?.force) {
          throw new AppError(
            'QUOTA_EXCEEDED',
            'The new limits are below the usage of some organizations; fix them or force with a remediation plan',
            { preflight: { ok: false, organizations: refused, dataDeleted: false } },
          );
        }
        if (refused.length) {
          await this.audit.record(tx, {
            actorPlatformUserId: change.actorId,
            action: 'platform.plan.downgrade_forced',
            entity: 'subscription_plan',
            entityId: change.priceCheckPlanId ?? null,
            after: { organizations: refused },
            reason: change.reason,
          });
        }
        const actor: EntitlementChange['actor'] = change.actorId
          ? { type: 'PLATFORM_USER', id: change.actorId }
          : { type: 'SYSTEM' };
        for (const t of tenantIds) {
          await scopeTxToTenant(tx, t);
          await this.sync.after(tx, t, before.get(t)!, { source: change.source, reason: change.reason, actor });
        }
      },
      { timeout: Math.max(15_000, tenantIds.length * 2_000), maxWait: 5_000 },
    );
  }

  private async limitViolations(tx: Tx, before: EffectiveEntitlements, after: EffectiveEntitlements) {
    const usage = await currentUsage(tx);
    const out: { featureKey: string; used: number; currentLimit: number | null; newLimit: number }[] = [];
    for (const [key, next] of Object.entries(after.limits)) {
      const prev = before.limits[key];
      const exact = usedFor(key, usage);
      if (next === null || exact === null || exact <= next) continue;
      if (prev !== null && prev !== undefined && prev <= next) continue; // not lowered by this change
      // compared exactly; shown as an integer (P10-T5)
      out.push({ featureKey: key, used: shownUsed(key, usage)!, currentLimit: prev ?? null, newLimit: next });
    }
    return out;
  }

  /** Price check of one organization against a plan it is on or scheduled to (cycle + depth band on that plan). */
  private async missingPrices(tx: Tx, tenantId: string, planId: string) {
    const sub = await loadCurrentSubscription(tx, tenantId);
    if (!sub || (sub.status !== 'TRIAL' && sub.status !== 'ACTIVE')) return [];
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const wants: { cycle: typeof sub.billingCycle }[] = [];
    if (sub.planId === planId) wants.push({ cycle: sub.billingCycle });
    if (sub.scheduledPlanId === planId) wants.push({ cycle: sub.scheduledBillingCycle ?? sub.billingCycle });
    const out: { path: string; message: string }[] = [];
    for (const w of wants) {
      const e = await this.sync.before(tx, tenantId, { planId });
      const levels = depthOf(e.limits[LIMIT_KEYS.maxHierarchyLevels], tenant.maxHierarchyLevels);
      if (!(await findPrice(tx, planId, w.cycle, levels))) {
        out.push({ path: 'prices', message: `no ${w.cycle} price for ${levels} levels (organization ${tenant.code})` });
      }
    }
    return out;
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
    const trialDays =
      input.trialDays ??
      trialDaysOf((await this.prisma.client.platformSetting.findUnique({ where: { key: BILLING_POLICY_KEY } }))?.value);
    try {
      const id = await this.prisma.client.$transaction(async (tx) => {
        const p = await tx.subscriptionPlan.create({
          data: {
            key: input.key,
            name: input.name,
            description: input.description ?? null,
            tierOrder: input.tierOrder,
            trialDays,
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
   * entitlement_history rows, a new entitlement_version and (if anything changed) a config_version bump — in the same
   * transaction as the plan change (C-M5). Limits lowered below an organization's usage → 409 QUOTA_EXCEEDED
   * (details.preflight) unless force + remediationPlan. A price list that leaves an organization on (or scheduled to)
   * the plan without a price for its cycle and depth band → 400 (C-M9).
   */
  async updatePlan(id: string, input: z.infer<typeof PlanUpdateRequest>, actorId: string) {
    const plan = await this.prisma.client.subscriptionPlan.findUnique({
      where: { id },
      include: { entitlements: true, prices: true },
    });
    if (!plan) throw new AppError('NOT_FOUND', 'Plan not found');
    if (input.entitlements) await this.validateEntitlements(input.entitlements);
    if (input.prices) this.validatePrices(input.prices);
    const { reason, entitlements, prices, force, remediationPlan, ...fields } = input;
    const tenantIds = entitlements || prices ? await this.tenantsWithCurrentSubscription({ planId: id }) : [];
    await this.changeCatalogue(tenantIds, {
      source: 'PLAN_EDIT',
      reason,
      actorId,
      preflight: entitlements ? { force } : undefined,
      priceCheckPlanId: id,
      apply: async (tx) => {
        await tx.subscriptionPlan.update({
          where: { id },
          data: { ...fields, ...(entitlements || prices ? { version: { increment: 1 } } : {}) },
        });
        await this.writeChildren(tx, id, entitlements, prices);
        await this.audit.record(tx, {
          actorPlatformUserId: actorId,
          action: 'platform.plan.updated',
          entity: 'subscription_plan',
          entityId: id,
          before: {
            ...fields,
            entitlements: entitlements ? plan.entitlements : undefined,
            prices: prices ? plan.prices.map((p) => ({ ...p, amount: p.amount.toFixed(2) })) : undefined,
          },
          after: { ...input, remediationPlan: remediationPlan ?? undefined },
          reason,
          metadata: { affectedTenants: tenantIds.length },
        });
      },
    });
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

  /**
   * Edits an add-on. A new limitIncrement changes the effective limit of every organization holding the add-on, so
   * those organizations get history + entitlement_version + config bump in the same transaction (S-M6 / F8).
   */
  async updateAddon(id: string, input: z.infer<typeof AddonUpdateRequest>, actorId: string | null = null) {
    const a = await this.prisma.client.addon.findUnique({ where: { id } });
    if (!a) throw new AppError('NOT_FOUND', 'Add-on not found');
    const { reason, prices, ...fields } = input;
    const affects = input.limitIncrement !== undefined && input.limitIncrement !== a.limitIncrement;
    const tenantIds = affects
      ? [
          ...new Set(
            (
              await this.prisma.withPlatform((tx) =>
                tx.tenantSubscriptionAddon.findMany({
                  where: { addonId: id, status: 'ACTIVE' },
                  select: { tenantId: true },
                }),
              )
            ).map((r) => r.tenantId),
          ),
        ]
      : [];
    let updated: Addon = a;
    await this.changeCatalogue(tenantIds, {
      source: 'ADDON',
      reason,
      actorId,
      apply: async (tx) => {
        updated = await tx.addon.update({
          where: { id },
          data: { ...fields, ...(prices ? { prices: prices } : {}) },
        });
        await this.audit.record(tx, {
          actorPlatformUserId: actorId,
          action: 'platform.addon.updated',
          entity: 'addon',
          entityId: id,
          before: addonRow(a),
          after: addonRow(updated),
          reason,
          metadata: { affectedTenants: tenantIds.length },
        });
      },
    });
    return addonRow(updated);
  }
}
