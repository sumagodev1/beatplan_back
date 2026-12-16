import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { BrandingUpdateRequest, DomainCreateRequest } from '../contracts/settings.js';
import { AuditService } from '../common/audit/audit.service.js';
import { AppError } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Tenant, TenantDomain } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { contrastWarnings, mergeBranding, readBranding } from './branding.js';
import { DomainVerifier, verificationRecordName } from './domain-verifier.js';
import { type ChannelFor, planRollback } from './config-rollback.js';
import { AuthzService } from '../rbac/authz.service.js';
import { calculateChannel, PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { PermissionsService } from '../rbac/permissions.service.js';
import { type ConfigSnapshotData, ConfigSnapshotDataSchema, TenantConfigService } from './tenant-config.service.js';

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
    private readonly catalogue: PermissionCatalogueService,
    private readonly permissions: PermissionsService,
    private readonly authz: AuthzService,
  ) {}

  /** F.6 channel of a permission set in this organization (rollback restores roles through the role state machine). */
  private async channelFor(tenantId: string): Promise<ChannelFor> {
    const [cat, modules] = await Promise.all([this.catalogue.load(tenantId), this.permissions.modules(tenantId)]);
    return (keys) => calculateChannel(cat, keys, modules);
  }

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
        before: { domain: d.domain, status: d.status },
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

  /** Loads + validates the stored snapshot of `version` (zod) — 404 / 409 INVALID_SNAPSHOT. */
  private async loadSnapshot(tx: Tx, version: number): Promise<ConfigSnapshotData> {
    const snap = await tx.tenantConfigSnapshot.findFirst({ where: { configVersion: version } });
    if (!snap) throw new AppError('NOT_FOUND', 'Configuration version not found');
    const parsed = ConfigSnapshotDataSchema.safeParse(snap.snapshotData);
    if (!parsed.success) {
      throw new AppError('CONFLICT', 'The stored configuration version is not valid and cannot be restored', {
        reason: 'INVALID_SNAPSHOT',
        issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    return parsed.data;
  }

  /**
   * D6 rollback preview: what a rollback to `version` would change (area, key, from, to) and whether any of it is
   * security relevant (auth / device policy sections, role permissions / channel / existence). Changes nothing.
   */
  async rollbackPreview(tenantId: string, version: number) {
    const t = await this.tenant(tenantId);
    if (version === t.configVersion) {
      throw new AppError('INVALID_TRANSITION', 'This is already the current configuration version');
    }
    const channelFor = await this.channelFor(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const plan = await planRollback(tx, tenantId, version, await this.loadSnapshot(tx, version), channelFor);
      return {
        version,
        currentVersion: t.configVersion,
        changes: plan.changes,
        securityChanges: plan.security.length > 0,
        warnings: plan.warnings,
      };
    });
  }

  /**
   * Restores the configuration of `version` in one transaction (branding, policies, terminology, masters, workflow
   * publication, roles), then records it as a NEW config version (history is never rewritten). Business records and
   * commercial data are untouched. Rows created after the snapshot are soft-deleted (roles too — never hard-deleted),
   * workflow versions unpublished; a role still held by users is kept with a warning, and a snapshot role whose key is
   * now used by another live role is not restored (warning). Security-relevant changes need
   * `confirmSecurityChanges: true` (else 409 CONFLICT SECURITY_CHANGES_REQUIRE_CONFIRMATION). Every changed row gets a
   * new version + updated_at so mobile delta sync picks it up.
   */
  async rollback(
    tenantId: string,
    version: number,
    input: { reason: string; confirmSecurityChanges?: boolean },
    actor: Actor,
  ) {
    const t = await this.tenant(tenantId);
    if (version === t.configVersion) {
      throw new AppError('INVALID_TRANSITION', 'This is already the current configuration version');
    }
    const { reason } = input;
    const channelFor = await this.channelFor(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      // Serialize concurrent configuration changes of this organization (FOR UPDATE on the tenant row).
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId}::uuid FOR UPDATE`;
      const data = await this.loadSnapshot(tx, version);
      const plan = await planRollback(tx, tenantId, version, data, channelFor);
      if (plan.security.length && !input.confirmSecurityChanges) {
        throw new AppError(
          'CONFLICT',
          'This rollback changes security settings (sign-in / device policy or role permissions); confirm to continue',
          { reason: 'SECURITY_CHANGES_REQUIRE_CONFIRMATION', changes: plan.security },
        );
      }
      const counts = await plan.apply(tx, reason);
      // Restored roles change who can do what: drop every cached authorization of the organization (M.2 #18) and
      // revoke sessions on a channel their user no longer has (audit L-4, batched).
      let revokedSessions = 0;
      if (counts.roles) {
        const ref = await this.authz.bump(tx, tenantId);
        revokedSessions = await this.authz.revokeLostChannelSessions(tx, ref, { allUsers: true }, new Date());
      }
      const warnings = plan.warnings;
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
        after: {
          configVersion,
          restoredFromVersion: version,
          restored: counts,
          warnings,
          securityChanges: plan.security.length > 0,
          revokedSessions,
        },
        reason,
      });
      return { restoredFromVersion: version, configVersion, restored: counts, revokedSessions, warnings };
    });
  }
}
