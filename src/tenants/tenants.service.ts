import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { TenantDetail, TenantListQuery, TenantUpdateRequest } from '../contracts/tenants.js';
import { AuditService } from '../common/audit/audit.service.js';
import { dateToDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { assertExportSize } from '../common/export/csv.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Prisma, Tenant } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { loadCurrentSubscription, plansFor, toSubscriptionSummary } from '../saas/subscription-view.js';
import { readBranding } from './branding.js';
import { TenantConfigService } from './tenant-config.service.js';
import { TenantLifecycleService } from './tenant-lifecycle.service.js';

/** tenant_code may change only while TRIAL and never activated (A2.5, C-30). */
export const codeEditable = (t: Pick<Tenant, 'status' | 'activatedAt'>) => t.status === 'TRIAL' && !t.activatedAt;

/** Profile fields whose change is a configuration change (shown in bootstrap / discover → config_version bump). */
const CONFIG_FIELDS = ['name', 'timezone', 'country', 'code'] as const;

/** Organization directory for the Super Admin (S04-085..089). */
@Injectable()
export class TenantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: TenantLifecycleService,
    private readonly config: TenantConfigService,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
  ) {}

  async detail(tenantId: string): Promise<TenantDetail> {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    const subscription = await this.prisma.withTenant(tenantId, async (tx) => {
      const sub = await loadCurrentSubscription(tx, tenantId);
      return sub ? toSubscriptionSummary(sub, await plansFor(tx, [sub]), tenant.timezone) : null;
    });
    return {
      id: tenant.id,
      code: tenant.code,
      name: tenant.name,
      legalName: tenant.legalName,
      industry: tenant.industry,
      country: tenant.country,
      timezone: tenant.timezone,
      status: tenant.status,
      configVersion: tenant.configVersion,
      entitlementVersion: tenant.entitlementVersion,
      maxHierarchyLevels: tenant.maxHierarchyLevels,
      contactName: tenant.contactName,
      contactEmail: tenant.contactEmail,
      contactPhone: tenant.contactPhone,
      address: tenant.address,
      templateKey: tenant.templateKey,
      branding: readBranding(tenant.branding),
      codeEditable: codeEditable(tenant),
      activatedAt: tenant.activatedAt?.toISOString() ?? null,
      createdAt: tenant.createdAt.toISOString(),
      updatedAt: tenant.updatedAt.toISOString(),
      subscription,
      allowedTransitions: await this.lifecycle.allowedFrom(tenant.status),
    };
  }

  /** Search / filter / sort / paginate (S04-089). Plan filter reads subscriptions through the platform policy. */
  /**
   * `exportMax` (close-out E8): every matching row instead of one page; more than `exportMax` rows → 400
   * VALIDATION_FAILED TOO_MANY_ROWS.
   */
  async list(q: z.infer<typeof TenantListQuery>, opts: { exportMax?: number } = {}) {
    return this.prisma.withPlatform(async (tx) => {
      const where: Prisma.TenantWhereInput = {
        ...(q.status ? { status: q.status } : {}),
        ...(q.industry ? { industry: { equals: q.industry, mode: 'insensitive' } } : {}),
        ...(q.country ? { country: q.country } : {}),
        ...(q.search
          ? {
              OR: [
                { name: { contains: q.search, mode: 'insensitive' } },
                { code: { contains: q.search, mode: 'insensitive' } },
                { legalName: { contains: q.search, mode: 'insensitive' } },
                { contactEmail: { contains: q.search, mode: 'insensitive' } },
              ],
            }
          : {}),
      };
      if (q.planKey) {
        const plan = await tx.subscriptionPlan.findUnique({ where: { key: q.planKey }, select: { id: true } });
        const subs = plan
          ? await tx.tenantSubscription.findMany({
              where: { planId: plan.id, status: { in: ['TRIAL', 'ACTIVE'] } },
              select: { tenantId: true },
            })
          : [];
        where.id = { in: subs.map((s) => s.tenantId) };
      }
      const total = await tx.tenant.count({ where });
      if (opts.exportMax !== undefined) assertExportSize(total, opts.exportMax);
      const rows = await tx.tenant.findMany({
        where,
        orderBy: [{ [q.sort]: q.order }, { id: 'asc' }],
        ...(opts.exportMax !== undefined ? {} : { skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
      });
      const subs = rows.length
        ? await tx.tenantSubscription.findMany({
            where: { tenantId: { in: rows.map((r) => r.id) } },
            orderBy: { createdAt: 'desc' },
          })
        : [];
      const plans = await plansFor(tx, subs);
      const current = new Map<string, (typeof subs)[number]>();
      for (const s of subs) {
        const prev = current.get(s.tenantId);
        const isCurrent = s.status === 'TRIAL' || s.status === 'ACTIVE';
        if (!prev || (isCurrent && prev.status !== 'TRIAL' && prev.status !== 'ACTIVE')) current.set(s.tenantId, s);
      }
      return {
        total,
        items: rows.map((t) => {
          const s = current.get(t.id);
          const p = s ? plans.get(s.planId) : undefined;
          return {
            id: t.id,
            code: t.code,
            name: t.name,
            legalName: t.legalName,
            industry: t.industry,
            country: t.country,
            status: t.status,
            configVersion: t.configVersion,
            maxHierarchyLevels: t.maxHierarchyLevels,
            activatedAt: t.activatedAt?.toISOString() ?? null,
            createdAt: t.createdAt.toISOString(),
            subscription: s
              ? {
                  planKey: p?.key ?? '',
                  planName: p?.name ?? '',
                  status: s.status,
                  billingCycle: s.billingCycle,
                  endDate: dateToDay(s.endDate),
                  paymentStatus: s.paymentStatus,
                }
              : null,
          };
        }),
      };
    });
  }

  async update(tenantId: string, input: z.infer<typeof TenantUpdateRequest>, actorId: string) {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    const { reason, ...fields } = input;
    if (fields.code !== undefined && fields.code !== tenant.code && !codeEditable(tenant)) {
      throw new AppError('CONFLICT', 'The organization code cannot change once the organization has been live', {
        field: 'code',
        reason: 'IMMUTABLE_AFTER_ACTIVATION',
      });
    }
    const changed = Object.fromEntries(
      Object.entries(fields).filter(([k, v]) => v !== undefined && v !== (tenant as Record<string, unknown>)[k]),
    );
    if (!Object.keys(changed).length) return this.detail(tenantId);
    try {
      await this.prisma.withTenant(tenantId, async (tx) => {
        // S-L11: re-check code editability on the row locked in this transaction (an activation committed between the
        // read above and this update must win).
        if ('code' in changed) {
          const [locked] = await tx.$queryRaw<{ status: string; activated_at: Date | null }[]>`
            SELECT status::text AS status, activated_at FROM tenants WHERE id = ${tenantId}::uuid FOR UPDATE`;
          if (
            !locked ||
            !codeEditable({ status: locked.status as Tenant['status'], activatedAt: locked.activated_at })
          ) {
            throw new AppError('CONFLICT', 'The organization code cannot change once the organization has been live', {
              field: 'code',
              reason: 'IMMUTABLE_AFTER_ACTIVATION',
            });
          }
        }
        await tx.tenant.update({ where: { id: tenantId }, data: changed });
        const before = Object.fromEntries(Object.keys(changed).map((k) => [k, (tenant as Record<string, unknown>)[k]]));
        await this.platformAudit.record(tx, {
          actorPlatformUserId: actorId,
          action: 'platform.tenant.updated',
          entity: 'tenant',
          entityId: tenantId,
          tenantId,
          before,
          after: changed,
          reason,
        });
        await this.audit.record(tx, {
          tenantId,
          action: 'tenant.profile_updated',
          entity: 'tenant',
          entityId: tenantId,
          before,
          after: changed,
          reason,
          metadata: { platformActorId: actorId },
        });
        if (CONFIG_FIELDS.some((f) => f in changed)) {
          await this.config.bump(tx, tenantId, {
            changeType: 'tenant.profile_updated',
            reason,
            actor: { type: 'PLATFORM_USER', id: actorId },
          });
        }
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'Organization code is already in use');
      throw e;
    }
    return this.detail(tenantId);
  }
}
