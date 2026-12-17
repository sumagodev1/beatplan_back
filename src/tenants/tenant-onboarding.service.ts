import { ORG_ADMIN_MARKER } from '../rbac/permission-keys.js';
import { randomUUID } from 'node:crypto';
import { provisionTrees } from '../hierarchy/hierarchy-provision.js';
import { Injectable } from '@nestjs/common';
import type { OnboardTenantRequest } from '../contracts/tenants.js';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dayToDate, periodEnd, todayIn } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { NotificationAdapter } from '../common/notify/notification.adapter.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { enabledModules, LIMIT_KEYS, resolveEntitlements } from '../saas/entitlements.js';
import { findPrice } from '../saas/pricing.js';
import { TenantConfigService } from './tenant-config.service.js';
import { TenantsService } from './tenants.service.js';
import { TemplatesService } from './templates.service.js';
import { roleChangeContext } from '../people/role-history.js';

/** Holders of this permission are organization admins for invitations (data: which role holds it; review L5). */
export const ADMIN_PERMISSION = ORG_ADMIN_MARKER;

type Input = OnboardTenantRequest;

/**
 * Organization onboarding wizard (I.1 "Organization wizard", S04-091..106, S02-065). ONE transaction creates the
 * organization, applies the template (roles, terminology, masters, workflows, policies, branding), the first Org Admin
 * (+ role), the subscription / trial, per-tenant entitlement overrides and level quotas, the status history row,
 * config snapshot v1, platform + tenant audit and the outbox event. Any failure rolls everything back.
 *
 * The invitation is sent AFTER the commit: a delivery failure never leaves a half-created organization, and the admin
 * stays usable (OTP sign-in by mobile / forgot-password) — the invite can be re-sent (S04-106).
 */
@Injectable()
export class TenantOnboardingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly templates: TemplatesService,
    private readonly config: TenantConfigService,
    private readonly tenants: TenantsService,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly notify: NotificationAdapter,
  ) {}

  async onboard(input: Input, actorId: string) {
    const code = input.company.code;
    if (await this.prisma.client.tenant.findUnique({ where: { code } })) {
      throw new AppError('DUPLICATE', 'Organization code is already in use', { field: 'company.code' });
    }
    const plan = await this.prisma.client.subscriptionPlan.findUnique({
      where: { key: input.subscription.planKey },
      include: { entitlements: true },
    });
    if (!plan || !plan.isActive) {
      throw new AppError('VALIDATION_FAILED', 'Unknown or inactive plan', [
        { path: 'subscription.planKey', message: 'unknown or inactive' },
      ]);
    }
    const { template, bundle } = await this.templates.requireActive(input.templateKey);
    const catalogue = await this.prisma.client.featureCatalogue.findMany({ where: { isActive: true } });
    const moduleKeys = new Set(catalogue.filter((c) => c.kind === 'MODULE').map((c) => c.key));
    const unknown = (input.modules ?? []).filter((m) => !moduleKeys.has(m));
    if (unknown.length) {
      throw new AppError('VALIDATION_FAILED', 'Unknown module keys', [
        { path: 'modules', message: `unknown: ${unknown.join(', ')}` },
      ]);
    }

    // Per-tenant overrides relative to the plan (C-22).
    const overrides: { featureKey: string; enabled: boolean | null; limitValue: number | null; unlimited: boolean }[] =
      [];
    if (input.modules) {
      const wanted = new Set(input.modules);
      const planOn = new Set(plan.entitlements.filter((e) => e.enabled).map((e) => e.featureKey));
      for (const key of moduleKeys) {
        if (wanted.has(key) !== planOn.has(key))
          overrides.push({ featureKey: key, enabled: wanted.has(key), limitValue: null, unlimited: false });
      }
    }
    const q = input.subscription.quotas;
    const limitOverride = (key: string, v: number | null | undefined) => {
      if (v === undefined) return;
      overrides.push({ featureKey: key, enabled: null, limitValue: v, unlimited: v === null });
    };
    limitOverride(LIMIT_KEYS.maxUsers, q?.maxUsers);
    limitOverride(LIMIT_KEYS.maxHierarchyLevels, q?.maxHierarchyLevels);
    limitOverride(LIMIT_KEYS.storageGb, q?.storageGb);
    const effective = resolveEntitlements(catalogue, plan.entitlements, [], overrides);
    const maxLevels = effective.limits[LIMIT_KEYS.maxHierarchyLevels] ?? 50;
    if (effective.limits[LIMIT_KEYS.maxUsers] === 0) {
      throw new AppError('VALIDATION_FAILED', 'The organization needs room for at least its first admin', [
        { path: 'subscription.quotas.maxUsers', message: 'must be at least 1' },
      ]);
    }
    for (const lq of input.subscription.levelQuotas ?? []) {
      if (lq.levelOrder > maxLevels) {
        throw new AppError('HIERARCHY_LIMIT_EXCEEDED', 'Level quota beyond the hierarchy depth entitlement', {
          levelOrder: lq.levelOrder,
          maxHierarchyLevels: maxLevels,
        });
      }
    }

    const tz = input.company.timezone;
    const start = input.subscription.startDate ?? todayIn(tz);
    const trial = input.subscription.trial;
    const trialDays = input.subscription.trialDays ?? plan.trialDays;
    const cycle = input.subscription.billingCycle;
    const end = trial ? addDays(start, Math.max(1, trialDays) - 1) : periodEnd(start, cycle);
    const price = trial ? null : await findPrice(this.prisma.client, plan.id, cycle, maxLevels);
    if (!trial && !price) {
      throw new AppError('VALIDATION_FAILED', 'No active price for this plan, billing cycle and hierarchy depth', [
        { path: 'subscription.billingCycle', message: `no price for ${cycle} / ${maxLevels} levels` },
      ]);
    }
    const status = trial ? 'TRIAL' : 'ACTIVE';
    const tenantId = randomUUID();
    const branding = this.templates.brandingFor(bundle, input.branding);
    const admin = input.admin;
    const employeeCode = admin.employeeCode ?? 'ADMIN-0001';
    const actor = { type: 'PLATFORM_USER' as const, id: actorId };

    let adminUserId: string;
    try {
      adminUserId = await this.prisma.withTenant(
        tenantId,
        async (tx) => {
          const now = new Date();
          await tx.tenant.create({
            data: {
              id: tenantId,
              code,
              name: input.company.name,
              legalName: input.company.legalName ?? null,
              industry: input.company.industry ?? template.industry ?? null,
              country: input.company.country,
              timezone: tz,
              status,
              branding,
              policyDefaults: bundle.policies as Prisma.InputJsonValue,
              maxHierarchyLevels: maxLevels,
              contactName: input.company.contactName,
              contactEmail: input.company.contactEmail,
              contactPhone: input.company.contactPhone ?? null,
              address: input.company.address ?? null,
              templateKey: template.key,
              activatedAt: status === 'ACTIVE' ? now : null,
              createdBy: actorId,
            },
          });
          const roleIds = await this.templates.apply(tx, tenantId, bundle, actor, new Set(enabledModules(effective)));
          const user = await tx.user.create({
            data: {
              tenantId,
              employeeCode,
              name: admin.name,
              mobile: admin.mobile,
              email: admin.email,
              status: 'ACTIVE',
            },
          });
          await roleChangeContext(tx, { actorUserId: null, reason: 'Organization created', source: 'ONBOARDING' });
          await tx.userRole.create({ data: { tenantId, userId: user.id, roleId: roleIds.get(bundle.adminRoleKey)! } });

          const sub = await tx.tenantSubscription.create({
            data: {
              tenantId,
              planId: plan.id,
              billingCycle: cycle,
              status: trial ? 'TRIAL' : 'ACTIVE',
              startDate: dayToDate(start),
              endDate: dayToDate(end),
              trialEndsOn: trial ? dayToDate(end) : null,
              priceAmount: price?.amount ?? null,
              currency: price?.currency ?? 'INR',
              levelsBand: maxLevels,
              paymentStatus: trial ? 'NOT_REQUIRED' : 'PENDING',
              createdBy: actorId,
            },
          });
          await tx.subscriptionHistory.create({
            data: {
              tenantId,
              subscriptionId: sub.id,
              action: 'CREATED',
              after: {
                planKey: plan.key,
                billingCycle: cycle,
                status: sub.status,
                startDate: start,
                endDate: end,
                priceAmount: price?.amount.toFixed(2) ?? null,
              },
              reason: input.reason ?? null,
              effectiveDate: dayToDate(start),
              actorType: 'PLATFORM_USER',
              actorPlatformUserId: actorId,
            },
          });
          for (const o of overrides) {
            await tx.tenantEntitlementOverride.create({
              data: { tenantId, ...o, reason: input.reason ?? 'onboarding', updatedBy: actorId },
            });
            await tx.entitlementHistory.create({
              data: {
                tenantId,
                featureKey: o.featureKey,
                previous: undefined,
                next: { enabled: o.enabled, limitValue: o.limitValue, unlimited: o.unlimited },
                source: 'ONBOARDING',
                reason: input.reason ?? null,
                effectiveDate: dayToDate(start),
                actorType: 'PLATFORM_USER',
                actorPlatformUserId: actorId,
              },
            });
          }
          const levelNames = new Map(bundle.hierarchyLevels.map((l) => [`${l.treeKey}:${l.levelOrder}`, l.name]));
          for (const lq of input.subscription.levelQuotas ?? []) {
            await tx.tenantHierarchyQuota.create({
              data: {
                tenantId,
                treeKey: lq.treeKey,
                levelOrder: lq.levelOrder,
                levelName: lq.levelName ?? levelNames.get(`${lq.treeKey}:${lq.levelOrder}`) ?? null,
                maxUsersInLevel: lq.maxUsersInLevel ?? null,
                maxUsersPerNode: lq.maxUsersPerNode ?? null,
                maxChildNodes: lq.maxChildNodes ?? null,
              },
            });
          }
          await provisionTrees(tx, tenantId, {
            maxLevels,
            templateLevels: bundle.hierarchyLevels,
            quotas: input.subscription.levelQuotas ?? [],
            trees: bundle.hierarchyTrees,
            levelFallbackLabels: bundle.hierarchyLevelFallbackLabels,
          });
          await tx.tenantStatusHistory.create({
            data: {
              tenantId,
              fromStatus: null,
              toStatus: status,
              action: 'create',
              reason: input.reason ?? null,
              actorType: 'PLATFORM_USER',
              actorPlatformUserId: actorId,
            },
          });
          await this.config.snapshotCurrent(tx, tenantId, { changeType: 'onboarding', reason: input.reason, actor });
          const summary = {
            code,
            name: input.company.name,
            status,
            planKey: plan.key,
            billingCycle: cycle,
            trial,
            templateKey: template.key,
            modules: Object.entries(effective.modules)
              .filter(([, on]) => on)
              .map(([k]) => k),
            adminUserId: user.id,
          };
          await this.platformAudit.record(tx, {
            actorPlatformUserId: actorId,
            action: 'platform.tenant.created',
            entity: 'tenant',
            entityId: tenantId,
            tenantId,
            after: summary,
            reason: input.reason ?? null,
          });
          await this.audit.record(tx, {
            tenantId,
            action: 'tenant.created',
            entity: 'tenant',
            entityId: tenantId,
            after: summary,
            reason: input.reason ?? null,
            metadata: { platformActorId: actorId },
          });
          await this.outbox.enqueue(tx, {
            tenantId,
            aggregateType: 'tenant',
            aggregateId: tenantId,
            eventType: 'tenant.created',
            payload: { code, status, planKey: plan.key, adminUserId: user.id },
          });
          return user.id;
        },
        { timeoutMs: 30_000 },
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        if (await this.prisma.client.tenant.findUnique({ where: { code } })) {
          throw new AppError('DUPLICATE', 'Organization code is already in use', { field: 'company.code' });
        }
        throw new AppError('DUPLICATE', 'The request or the template contains duplicate entries; nothing was created');
      }
      throw e;
    }

    const invitation = await this.sendInvitation(tenantId, adminUserId);
    const tenant = await this.tenants.detail(tenantId);
    return {
      tenant,
      admin: {
        id: adminUserId,
        name: admin.name,
        email: admin.email,
        mobile: admin.mobile,
        employeeCode,
        roleKey: bundle.adminRoleKey,
      },
      invitation: { status: invitation, channel: 'EMAIL' as const },
    };
  }

  /**
   * Org Admin invitation (e-mail via the notification adapter). Never throws: a failure is recorded and returned as
   * FAILED; the account itself is complete and can sign in by OTP or reset its password (S04-106).
   */
  /**
   * Re-sends the Org Admin invitation (S-L4): a reason is required and the target must hold an admin role — the
   * template's adminRoleKey or any live role with the `role.record.manage` permission (data, not a hard-coded user). Default
   * target: the earliest user holding such a role.
   */
  async resendInvitation(tenantId: string, userId: string | undefined, reason: string, actorId: string) {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    const template = tenant.templateKey
      ? await this.prisma.client.tenantTemplate.findUnique({ where: { key: tenant.templateKey } })
      : null;
    const adminRoleKey = (template?.bundle as { adminRoleKey?: unknown } | null)?.adminRoleKey;
    const target = await this.prisma.withTenant(tenantId, async (tx) => {
      const adminRoles = await tx.role.findMany({
        where: {
          deletedAt: null,
          OR: [
            ...(typeof adminRoleKey === 'string' ? [{ key: adminRoleKey }] : []),
            { permissionKeys: { has: ADMIN_PERMISSION } },
          ],
        },
        select: { id: true },
      });
      const holders = await tx.userRole.findMany({
        where: { roleId: { in: adminRoles.map((r) => r.id) }, ...(userId ? { userId } : {}) },
        select: { userId: true },
      });
      if (userId) {
        const exists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
        if (!exists) throw new AppError('NOT_FOUND', 'User not found');
        if (!holders.length) {
          throw new AppError('VALIDATION_FAILED', 'The user does not hold an organization admin role', [
            { path: 'userId', message: 'not an organization admin' },
          ]);
        }
        return userId;
      }
      const first = await tx.user.findFirst({
        where: { id: { in: holders.map((h) => h.userId) } },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      return first?.id ?? null;
    });
    if (!target) throw new AppError('NOT_FOUND', 'No organization admin to invite');
    return { status: await this.sendInvitation(tenantId, target, { reason, actorId }), userId: target };
  }

  async sendInvitation(
    tenantId: string,
    userId: string,
    by?: { reason: string; actorId: string },
  ): Promise<'SENT' | 'FAILED'> {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    const user = await this.prisma.withTenant(tenantId, (tx) => tx.user.findUnique({ where: { id: userId } }));
    if (!tenant || !user) throw new AppError('NOT_FOUND', 'Organization admin not found');
    if (!user.email) throw new AppError('VALIDATION_FAILED', 'The admin has no e-mail address');
    let status: 'SENT' | 'FAILED' = 'SENT';
    try {
      await this.notify.send({
        tenantId,
        channel: 'EMAIL',
        to: user.email,
        template: 'tenant.admin_invitation',
        subject: `You are the administrator of ${tenant.name} on Beatplan`,
        text:
          `Hello ${user.name},\n\nYour organization ${tenant.name} is ready. Sign in on the web with organization code ` +
          `${tenant.code} and your mobile number ${user.mobile} (one-time code), or choose "Forgot password" to set a ` +
          'password.',
        data: { orgCode: tenant.code, userId },
      });
    } catch (e) {
      status = 'FAILED';
      logger.warn({ err: e, tenantId }, 'org admin invitation delivery failed');
    }
    await this.prisma.withTenant(tenantId, async (tx) => {
      await this.platformAudit.record(tx, {
        action: status === 'SENT' ? 'platform.tenant.invitation_sent' : 'platform.tenant.invitation_failed',
        entity: 'user',
        entityId: userId,
        tenantId,
        ...(by ? { actorPlatformUserId: by.actorId, reason: by.reason, metadata: { resend: true } } : {}),
      });
      await this.outbox.enqueue(tx, {
        tenantId,
        aggregateType: 'user',
        aggregateId: userId,
        eventType: status === 'SENT' ? 'tenant.admin_invited' : 'tenant.admin_invitation_failed',
        payload: { userId },
      });
    });
    return status;
  }
}
