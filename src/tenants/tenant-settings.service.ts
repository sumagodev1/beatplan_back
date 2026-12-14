import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { BrandingUpdateRequest, DomainCreateRequest } from '../contracts/settings.js';
import { AuditService } from '../common/audit/audit.service.js';
import { AppError } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Prisma, Tenant, TenantDomain } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { contrastWarnings, mergeBranding, readBranding } from './branding.js';
import { DomainVerifier, verificationRecordName } from './domain-verifier.js';
import { type ConfigSnapshotData, TenantConfigService } from './tenant-config.service.js';

type Actor = { type: 'PLATFORM_USER'; id: string };
const CUSTOM_DOMAIN_FEATURE = 'custom_domain';

function domainRow(d: TenantDomain) {
  return {
    id: d.id,
    domain: d.domain,
    status: d.status as 'PENDING' | 'VERIFIED' | 'FAILED',
    verificationMethod: d.verificationMethod,
    verificationRecord:
      d.status !== 'VERIFIED' && d.verificationToken
        ? { type: 'TXT' as const, name: verificationRecordName(d.domain), value: d.verificationToken }
        : null,
    verifiedAt: d.verifiedAt?.toISOString() ?? null,
    lastCheckedAt: d.lastCheckedAt?.toISOString() ?? null,
    lastError: d.lastError,
    createdAt: d.createdAt.toISOString(),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Super Admin organization settings (SA-05): branding (I.1 Branding, WCAG warnings), custom domains (verification
 * adapter) and configuration versions with rollback (I.1 Config versions). Every change: tenant transaction,
 * config_version bump + snapshot, platform + tenant audit with reason.
 */
@Injectable()
export class TenantSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: TenantConfigService,
    private readonly entitlements: EntitlementService,
    private readonly verifier: DomainVerifier,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
  ) {}

  private async tenant(tenantId: string): Promise<Tenant> {
    const t = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    return t;
  }

  private async auditBoth(
    tx: Tx,
    tenantId: string,
    actor: Actor,
    e: { action: string; entity: string; entityId: string; before?: unknown; after?: unknown; reason: string },
  ) {
    await this.platformAudit.record(tx, {
      ...e,
      action: `platform.${e.action}`,
      actorPlatformUserId: actor.id,
      tenantId,
    });
    await this.audit.record(tx, { ...e, tenantId, metadata: { platformActorId: actor.id } });
  }

  // ── branding ──
  async branding(tenantId: string) {
    const t = await this.tenant(tenantId);
    const branding = readBranding(t.branding);
    return { branding, warnings: contrastWarnings(branding), configVersion: t.configVersion };
  }

  async updateBranding(tenantId: string, input: z.infer<typeof BrandingUpdateRequest>, actor: Actor) {
    const t = await this.tenant(tenantId);
    const { reason, ...change } = input;
    const before = readBranding(t.branding);
    const after = mergeBranding(t.branding, change);
    if (same(before, after)) {
      throw new AppError('VALIDATION_FAILED', 'Nothing to change', [{ path: 'branding', message: 'unchanged' }]);
    }
    const configVersion = await this.prisma.withTenant(tenantId, async (tx) => {
      await tx.tenant.update({ where: { id: tenantId }, data: { branding: after } });
      const v = await this.config.bump(tx, tenantId, { changeType: 'branding', reason, actor });
      await this.auditBoth(tx, tenantId, actor, {
        action: 'tenant.branding_updated',
        entity: 'tenant',
        entityId: tenantId,
        before,
        after,
        reason,
      });
      return v;
    });
    return { branding: after, warnings: contrastWarnings(after), configVersion };
  }

  // ── custom domains ──
  async domains(tenantId: string) {
    await this.tenant(tenantId);
    const rows = await this.prisma.client.tenantDomain.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
    return rows.map(domainRow);
  }

  async addDomain(tenantId: string, input: z.infer<typeof DomainCreateRequest>, actor: Actor) {
    const t = await this.tenant(tenantId);
    await this.entitlements.assertEnabled(t, CUSTOM_DOMAIN_FEATURE);
    try {
      return await this.prisma.withTenant(tenantId, async (tx) => {
        const d = await tx.tenantDomain.create({
          data: {
            tenantId,
            domain: input.domain,
            verificationToken: `beatplan-verify=${randomBytes(16).toString('hex')}`,
            createdBy: actor.id,
          },
        });
        await this.auditBoth(tx, tenantId, actor, {
          action: 'tenant.domain_added',
          entity: 'tenant_domain',
          entityId: d.id,
          after: { domain: d.domain },
          reason: input.reason,
        });
        return domainRow(d);
      });
    } catch (e) {
      // Never reveal which organization holds a domain.
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'This domain is already registered');
      throw e;
    }
  }

  private async requireDomain(tenantId: string, domainId: string) {
    const d = await this.prisma.client.tenantDomain.findFirst({ where: { id: domainId, tenantId } });
    if (!d) throw new AppError('NOT_FOUND', 'Domain not found');
    return d;
  }

  async verifyDomain(tenantId: string, domainId: string, actor: Actor) {
    await this.tenant(tenantId);
    const d = await this.requireDomain(tenantId, domainId);
    if (d.status === 'VERIFIED') return domainRow(d);
    const result = await this.verifier.verify(d.domain, d.verificationToken ?? '');
    return this.prisma.withTenant(tenantId, async (tx) => {
      const updated = await tx.tenantDomain.update({
        where: { id: d.id },
        data: {
          status: result.ok ? 'VERIFIED' : 'FAILED',
          verifiedAt: result.ok ? new Date() : null,
          lastCheckedAt: new Date(),
          lastError: result.ok ? null : (result.error ?? 'Verification failed'),
        },
      });
      await this.auditBoth(tx, tenantId, actor, {
        action: result.ok ? 'tenant.domain_verified' : 'tenant.domain_verification_failed',
        entity: 'tenant_domain',
        entityId: d.id,
        before: { status: d.status },
        after: { status: updated.status, error: updated.lastError },
        reason: 'Domain verification',
      });
      return domainRow(updated);
    });
  }

  async removeDomain(tenantId: string, domainId: string, reason: string, actor: Actor) {
    await this.tenant(tenantId);
    const d = await this.requireDomain(tenantId, domainId);
    await this.prisma.withTenant(tenantId, async (tx) => {
      await tx.tenantDomain.delete({ where: { id: d.id } });
      await this.auditBoth(tx, tenantId, actor, {
        action: 'tenant.domain_removed',
        entity: 'tenant_domain',
        entityId: d.id,
        before: domainRow(d),
        reason,
      });
    });
    return { id: d.id, removed: true as const };
  }

  // ── configuration snapshots ──
  async snapshots(tenantId: string, page: number, pageSize: number) {
    const t = await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const [rows, total] = await Promise.all([
        tx.tenantConfigSnapshot.findMany({
          orderBy: { configVersion: 'desc' },
          skip: (page - 1) * pageSize,
          take: pageSize,
          select: {
            configVersion: true,
            changeType: true,
            reason: true,
            actorType: true,
            actorId: true,
            createdAt: true,
          },
        }),
        tx.tenantConfigSnapshot.count(),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          ...r,
          createdAt: r.createdAt.toISOString(),
          current: r.configVersion === t.configVersion,
        })),
      };
    });
  }

  async snapshot(tenantId: string, version: number) {
    const t = await this.tenant(tenantId);
    const s = await this.prisma.withTenant(tenantId, (tx) =>
      tx.tenantConfigSnapshot.findFirst({ where: { configVersion: version } }),
    );
    if (!s) throw new AppError('NOT_FOUND', 'Configuration version not found');
    return {
      configVersion: s.configVersion,
      changeType: s.changeType,
      reason: s.reason,
      actorType: s.actorType,
      actorId: s.actorId,
      createdAt: s.createdAt.toISOString(),
      current: s.configVersion === t.configVersion,
      data: s.snapshotData as Record<string, unknown>,
    };
  }

  /**
   * Restores the configuration of `version` in one transaction (branding, policies, terminology, masters, workflow
   * publication, roles), then records it as a NEW config version (history is never rewritten). Business records and
   * commercial data are untouched. Terminology / masters created after the snapshot are soft-deleted, workflow
   * versions unpublished; a role created later is removed only when no user holds it (else kept, with a warning).
   * Every changed row gets a new version + updated_at so mobile delta sync picks it up.
   */
  async rollback(tenantId: string, version: number, reason: string, actor: Actor) {
    const t = await this.tenant(tenantId);
    if (version === t.configVersion) {
      throw new AppError('INVALID_TRANSITION', 'This is already the current configuration version');
    }
    return this.prisma.withTenant(tenantId, async (tx) => {
      const snap = await tx.tenantConfigSnapshot.findFirst({ where: { configVersion: version } });
      if (!snap) throw new AppError('NOT_FOUND', 'Configuration version not found');
      const data = snap.snapshotData as unknown as ConfigSnapshotData;
      if (data?.schema !== 1) throw new AppError('CONFLICT', 'Unsupported snapshot format', { schema: data?.schema });
      const now = new Date();
      const warnings: string[] = [];
      const counts = { terminology: 0, masterLists: 0, masterValues: 0, workflows: 0, roles: 0 };

      await tx.tenant.update({
        where: { id: tenantId },
        data: {
          branding: data.tenant.branding ?? {},
          policyDefaults: data.tenant.policies ?? {},
        },
      });

      // Terminology
      const terms = await tx.tenantTerminology.findMany();
      const termSnap = new Map(data.terminology.map((x) => [x.id, x]));
      for (const cur of terms) {
        const want = termSnap.get(cur.id);
        const deleted = want ? !!want.deletedAt : true;
        if (!want && cur.deletedAt) continue;
        if (want && same(cur.labels, want.labels) && !!cur.deletedAt === deleted) continue;
        await tx.tenantTerminology.update({
          where: { id: cur.id },
          data: {
            labels: (want?.labels ?? cur.labels) as Prisma.InputJsonValue,
            deletedAt: deleted ? (cur.deletedAt ?? now) : null,
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        counts.terminology++;
      }
      for (const want of data.terminology) {
        if (terms.some((x) => x.id === want.id)) continue;
        await tx.tenantTerminology.create({
          data: {
            id: want.id,
            tenantId,
            key: want.key,
            labels: want.labels as Prisma.InputJsonValue,
            deletedAt: want.deletedAt ? new Date(want.deletedAt) : null,
            updatedAt: now,
          },
        });
        counts.terminology++;
      }

      // Master lists, then values
      const lists = await tx.masterList.findMany();
      const listSnap = new Map(data.masterLists.map((x) => [x.id, x]));
      for (const cur of lists) {
        const want = listSnap.get(cur.id);
        const deleted = want ? !!want.deletedAt : true;
        if (want && same(cur.labels, want.labels) && !!cur.deletedAt === deleted) continue;
        if (!want && cur.deletedAt) continue;
        await tx.masterList.update({
          where: { id: cur.id },
          data: {
            labels: (want?.labels ?? cur.labels) as Prisma.InputJsonValue,
            deletedAt: deleted ? (cur.deletedAt ?? now) : null,
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        counts.masterLists++;
      }
      for (const want of data.masterLists) {
        if (lists.some((x) => x.id === want.id)) continue;
        await tx.masterList.create({
          data: {
            id: want.id,
            tenantId,
            key: want.key,
            labels: want.labels as Prisma.InputJsonValue,
            isSystem: want.isSystem,
            deletedAt: want.deletedAt ? new Date(want.deletedAt) : null,
            updatedAt: now,
          },
        });
        counts.masterLists++;
      }
      const values = await tx.masterValue.findMany();
      const valueSnap = new Map(data.masterValues.map((x) => [x.id, x]));
      for (const cur of values) {
        const want = valueSnap.get(cur.id);
        const deleted = want ? !!want.deletedAt : true;
        if (!want && cur.deletedAt) continue;
        if (
          want &&
          same(cur.labels, want.labels) &&
          cur.sortOrder === want.sortOrder &&
          cur.active === want.active &&
          !!cur.deletedAt === deleted
        )
          continue;
        await tx.masterValue.update({
          where: { id: cur.id },
          data: {
            labels: (want?.labels ?? cur.labels) as Prisma.InputJsonValue,
            sortOrder: want?.sortOrder ?? cur.sortOrder,
            active: want?.active ?? false,
            deletedAt: deleted ? (cur.deletedAt ?? now) : null,
            version: { increment: 1 },
            updatedAt: now,
          },
        });
        counts.masterValues++;
      }
      for (const want of data.masterValues) {
        if (values.some((x) => x.id === want.id)) continue;
        await tx.masterValue.create({
          data: {
            id: want.id,
            tenantId,
            listId: want.listId,
            code: want.code,
            labels: want.labels as Prisma.InputJsonValue,
            sortOrder: want.sortOrder,
            active: want.active,
            deletedAt: want.deletedAt ? new Date(want.deletedAt) : null,
            updatedAt: now,
          },
        });
        counts.masterValues++;
      }

      // Workflow publication (definitions are immutable versions)
      const workflows = await tx.workflowDefinition.findMany();
      const wfSnap = new Map(data.workflows.map((x) => [x.id, x]));
      for (const cur of workflows) {
        const want = wfSnap.get(cur.id)?.isPublished ?? false;
        if (cur.isPublished === want) continue;
        await tx.workflowDefinition.update({ where: { id: cur.id }, data: { isPublished: want } });
        counts.workflows++;
      }
      for (const want of data.workflows) {
        if (workflows.some((x) => x.id === want.id)) continue;
        await tx.workflowDefinition.create({
          data: {
            id: want.id,
            tenantId,
            key: want.key,
            version: want.version,
            isPublished: want.isPublished,
            definition: want.definition as Prisma.InputJsonValue,
          },
        });
        counts.workflows++;
      }

      // Roles (role rows referenced by users are kept)
      const roles = await tx.role.findMany();
      const roleSnap = new Map(data.roles.map((x) => [x.id, x]));
      for (const cur of roles) {
        const want = roleSnap.get(cur.id);
        if (!want) {
          const holders = await tx.userRole.count({ where: { roleId: cur.id } });
          if (holders > 0) {
            warnings.push(
              `Role ${cur.key} was created after version ${version} and still has ${holders} user(s); kept`,
            );
          } else {
            await tx.role.delete({ where: { id: cur.id } });
            counts.roles++;
          }
          continue;
        }
        if (
          cur.name === want.name &&
          cur.channel === want.channel &&
          same([...cur.permissionKeys].sort(), [...want.permissionKeys].sort())
        )
          continue;
        await tx.role.update({
          where: { id: cur.id },
          data: { name: want.name, channel: want.channel, permissionKeys: want.permissionKeys },
        });
        counts.roles++;
      }
      for (const want of data.roles) {
        if (roles.some((x) => x.id === want.id)) continue;
        await tx.role.create({
          data: {
            id: want.id,
            tenantId,
            key: want.key,
            name: want.name,
            channel: want.channel,
            permissionKeys: want.permissionKeys,
            isSystem: want.isSystem,
          },
        });
        counts.roles++;
      }

      const configVersion = await this.config.bump(tx, tenantId, {
        changeType: 'rollback',
        reason: `Rollback to version ${version}: ${reason}`,
        actor,
      });
      await this.auditBoth(tx, tenantId, actor, {
        action: 'tenant.config_rolled_back',
        entity: 'tenant_config',
        entityId: tenantId,
        before: { configVersion: t.configVersion },
        after: { configVersion, restoredFromVersion: version, restored: counts, warnings },
        reason,
      });
      return { restoredFromVersion: version, configVersion, restored: counts, warnings };
    });
  }
}
