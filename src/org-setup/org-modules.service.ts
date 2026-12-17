import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { OrgModuleUpdateRequest } from '../contracts/org-setup.js';
import { PolicyService } from '../policy/policy.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';

type In<T extends z.ZodType> = z.output<T>;
type Labels = Record<string, string>;

/**
 * Organization module settings (I.2 "enable / disable modules within the subscription; module-specific settings",
 * screen OA-25, P7-B2). A switch only narrows the subscription: a module outside it cannot be switched on (403
 * MODULE_NOT_ENABLED), switching one off never deletes data (its routes, sync datasets, menus and permissions answer
 * MODULE_NOT_ENABLED until it is on again). Module-specific settings are the organization-level policy fields of the
 * module's policy sections (feature_catalogue.policy_sections — data).
 */
@Injectable()
export class OrgModulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    private readonly policy: PolicyService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly config: TenantConfigService,
  ) {}

  private async tenantRef(tenantId: string) {
    return this.prisma.client.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { id: true, entitlementVersion: true, timezone: true },
    });
  }

  private catalogue() {
    return this.prisma.client.featureCatalogue.findMany({
      where: { kind: 'MODULE', isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
    });
  }

  async list(auth: AuthContext) {
    const [tenant, cat, org] = await Promise.all([
      this.tenantRef(auth.tenantId),
      this.catalogue(),
      this.policy.getOrg(auth),
    ]);
    const snap = await this.entitlements.snapshot(tenant);
    const rows = await this.prisma.withTenant(auth.tenantId, (tx) => tx.tenantModuleSetting.findMany());
    const byKey = new Map(rows.map((r) => [r.moduleKey, r]));
    const users = await this.prisma.withTenant(auth.tenantId, (tx) =>
      tx.user.findMany({
        where: { id: { in: rows.map((r) => r.updatedBy).filter((x): x is string => !!x) } },
        select: { id: true, name: true },
      }),
    );
    const names = new Map(users.map((u) => [u.id, u.name]));
    const subscription = snap.subscriptionModules ?? snap.entitlements.modules;
    const effective = org.effective as Record<string, Record<string, unknown>>;
    return {
      subscriptionActive: snap.subscriptionActive,
      policyVersion: org.version,
      modules: cat.map((m) => {
        const row = byKey.get(m.key);
        const inSubscription = subscription[m.key] === true;
        const orgEnabled = row ? row.enabled : true;
        const sections = m.policySections;
        return {
          key: m.key,
          labels: (m.labels ?? {}) as Labels,
          category: m.category,
          inSubscription,
          orgEnabled,
          enabled: snap.subscriptionActive && inSubscription && orgEnabled,
          version: row?.version ?? 0,
          reason: row?.reason ?? null,
          updatedAt: row ? row.updatedAt.toISOString() : null,
          updatedBy: row?.updatedBy ? { id: row.updatedBy, name: names.get(row.updatedBy) ?? '' } : null,
          settings: {
            sections,
            fields: org.fields
              .filter((f) => sections.includes(f.section) && !f.orgOnly)
              .map((f) => ({
                path: f.path,
                section: f.section,
                kind: f.kind,
                options: f.options,
                min: f.min,
                max: f.max,
                integer: f.integer,
                unit: f.unit,
                default: f.default,
                labels: f.labels,
              })),
            values: Object.fromEntries(sections.map((s) => [s, effective[s] ?? {}])),
          },
        };
      }),
    };
  }

  async update(auth: AuthContext, key: string, input: In<typeof OrgModuleUpdateRequest>) {
    const cat = (await this.catalogue()).find((m) => m.key === key);
    if (!cat) throw new AppError('NOT_FOUND', 'Module not found');
    if (input.enabled === undefined && input.settings === undefined)
      throw invalid('Nothing to change', [{ path: 'enabled', code: 'NO_CHANGE' }]);
    const tenant = await this.tenantRef(auth.tenantId);
    const snap = await this.entitlements.snapshot(tenant);
    const subscription = snap.subscriptionModules ?? snap.entitlements.modules;
    // Only modules of the subscription are the organization's to switch (A2.5: plans decide what exists)
    if (!subscription[key] || !snap.subscriptionActive)
      throw new AppError('MODULE_NOT_ENABLED', 'This module is not part of your subscription', {
        key,
        reason: 'NOT_IN_SUBSCRIPTION',
        upgradeHint: true,
      });
    if (input.settings !== undefined) {
      if (!(RequestContext.get()?.scopes?.has(PERM.orgPolicyManage) ?? false))
        throw new AppError('FORBIDDEN', 'You do not have access to this function', {
          permission: PERM.orgPolicyManage,
        });
      const issues: FieldIssue[] = [];
      if (input.policyVersion === undefined) issues.push({ path: 'policyVersion', code: 'REQUIRED' });
      for (const section of Object.keys(input.settings))
        if (!cat.policySections.includes(section))
          issues.push({ path: `settings.${section}`, code: 'NOT_A_MODULE_SETTING', params: { module: key } });
      if (issues.length) throw invalid('Invalid module settings', issues);
    }
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${auth.tenantId}::uuid FOR UPDATE`;
      const row = await tx.tenantModuleSetting.findUnique({
        where: { tenantId_moduleKey: { tenantId: auth.tenantId, moduleKey: key } },
      });
      const current = row?.version ?? 0;
      if (current !== input.version)
        throw new AppError('CONFLICT', 'The module was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: current,
        });
      const wasOn = row ? row.enabled : true;
      if (input.enabled !== undefined && input.enabled !== wasOn) await this.switch(tx, auth, key, input, row?.id);
      if (input.settings !== undefined)
        await this.policy.patchOrgIn(tx, auth, input.settings, {
          reason: input.reason,
          version: input.policyVersion!,
        });
    });
    this.entitlements.invalidate(auth.tenantId);
    return (await this.list(auth)).modules.find((m) => m.key === key)!;
  }

  private async switch(
    tx: Tx,
    auth: AuthContext,
    key: string,
    input: In<typeof OrgModuleUpdateRequest>,
    rowId: string | undefined,
  ) {
    const now = new Date();
    const enabled = input.enabled!;
    if (rowId)
      await tx.tenantModuleSetting.update({
        where: { id: rowId },
        data: { enabled, reason: input.reason, updatedBy: auth.userId, updatedAt: now, version: { increment: 1 } },
      });
    else
      await tx.tenantModuleSetting.create({
        data: { tenantId: auth.tenantId, moduleKey: key, enabled, reason: input.reason, updatedBy: auth.userId },
      });
    // entitlement_version is the cache key of every module check (guards, authorization, bootstrap, menus)
    await tx.tenant.update({ where: { id: auth.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await this.config.bump(tx, auth.tenantId, {
      changeType: enabled ? 'modules.enabled' : 'modules.disabled',
      reason: input.reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: enabled ? 'org.module_enabled' : 'org.module_disabled',
      entity: 'module',
      entityId: null,
      before: { key, enabled: !enabled },
      after: { key, enabled },
      reason: input.reason,
      metadata: { sensitive: true, module: key },
    });
    await this.outbox.enqueue(tx, {
      tenantId: auth.tenantId,
      aggregateType: 'module',
      aggregateId: auth.tenantId,
      eventType: enabled ? 'org.module_enabled' : 'org.module_disabled',
      payload: { module: key, enabled },
    });
  }
}
