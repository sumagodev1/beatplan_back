import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { TemplateBundle, type TemplateCreateRequest, type TemplateUpdateRequest } from '../contracts/tenants.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Prisma, TenantTemplate } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { mergeBranding } from './branding.js';
import type { ConfigActor } from './tenant-config.service.js';

export function parseBundle(json: unknown): TemplateBundle {
  const r = TemplateBundle.safeParse(json);
  if (!r.success) throw new AppError('INTERNAL_ERROR', 'Tenant template bundle is invalid');
  return r.data;
}

function row(t: TenantTemplate, withBundle: boolean) {
  const bundle = TemplateBundle.safeParse(t.bundle);
  const b = bundle.success ? bundle.data : null;
  return {
    id: t.id,
    key: t.key,
    name: t.name,
    description: t.description,
    industry: t.industry,
    isActive: t.isActive,
    version: t.version,
    summary: {
      terminology: b?.terminology.length ?? 0,
      masters: b?.masters.length ?? 0,
      workflows: b?.workflows.length ?? 0,
      roles: b?.roles.length ?? 0,
    },
    ...(withBundle && b ? { bundle: b } : {}),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

/**
 * Tenant templates (A2.5 "a new tenant can clone settings from a blueprint / industry template"). A template is a
 * JSON bundle of policies, branding, terminology, masters, workflows, roles and default hierarchy levels; onboarding
 * copies it into the new organization's own rows (later edits never change the template). Full Blueprint Studio:
 * Phase 13.
 */
@Injectable()
export class TemplatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
  ) {}

  async list() {
    const rows = await this.prisma.client.tenantTemplate.findMany({ orderBy: { key: 'asc' } });
    return rows.map((t) => row(t, false));
  }

  async get(key: string) {
    const t = await this.prisma.client.tenantTemplate.findUnique({ where: { key } });
    if (!t) throw new AppError('NOT_FOUND', 'Template not found');
    return row(t, true);
  }

  // S-L6: role permissionKeys in a template are NOT validated yet — the permission catalogue arrives in Phase 4
  // (GAPS). Until then every key is recorded in the audit metadata and logged so an unknown key can be found later.
  async create(input: z.infer<typeof TemplateCreateRequest>) {
    try {
      return await this.prisma.client.$transaction(async (tx) => {
        const t = await tx.tenantTemplate.create({
          data: {
            key: input.key,
            name: input.name,
            description: input.description ?? null,
            industry: input.industry ?? null,
            bundle: input.bundle as unknown as Prisma.InputJsonValue,
          },
        });
        await this.audit.record(tx, {
          action: 'platform.template.created',
          entity: 'tenant_template',
          entityId: t.id,
          after: { key: t.key, name: t.name },
          reason: input.reason,
          metadata: { unvalidatedPermissionKeys: rolePermissionKeys(input.bundle) },
        });
        logUnvalidatedPermissions(t.key, input.bundle);
        return row(t, true);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'A template with this key already exists');
      throw e;
    }
  }

  async update(key: string, input: z.infer<typeof TemplateUpdateRequest>) {
    return this.prisma.client.$transaction(async (tx) => {
      const t = await tx.tenantTemplate.findUnique({ where: { key } });
      if (!t) throw new AppError('NOT_FOUND', 'Template not found');
      const updated = await tx.tenantTemplate.update({
        where: { id: t.id },
        data: {
          name: input.name,
          description: input.description,
          industry: input.industry,
          isActive: input.isActive,
          ...(input.bundle
            ? { bundle: input.bundle as unknown as Prisma.InputJsonValue, version: { increment: 1 } }
            : {}),
        },
      });
      await this.audit.record(tx, {
        action: 'platform.template.updated',
        entity: 'tenant_template',
        entityId: t.id,
        before: { name: t.name, isActive: t.isActive, version: t.version },
        after: { name: updated.name, isActive: updated.isActive, version: updated.version },
        reason: input.reason,
        ...(input.bundle ? { metadata: { unvalidatedPermissionKeys: rolePermissionKeys(input.bundle) } } : {}),
      });
      if (input.bundle) logUnvalidatedPermissions(key, input.bundle);
      return row(updated, true);
    });
  }

  /** Active template by key (onboarding). */
  async requireActive(key: string): Promise<{ template: TenantTemplate; bundle: TemplateBundle }> {
    const t = await this.prisma.client.tenantTemplate.findUnique({ where: { key } });
    if (!t || !t.isActive) {
      throw new AppError('VALIDATION_FAILED', 'Unknown or inactive template', [
        { path: 'templateKey', message: 'unknown or inactive' },
      ]);
    }
    return { template: t, bundle: parseBundle(t.bundle) };
  }

  /**
   * Copies a bundle into a NEW organization (inside its withTenant transaction). Returns the role ids by key.
   */
  async apply(tx: Tx, tenantId: string, bundle: TemplateBundle, _actor: ConfigActor): Promise<Map<string, string>> {
    const roleIds = new Map<string, string>();
    for (const r of bundle.roles) {
      const role = await tx.role.create({
        data: {
          tenantId,
          key: r.key,
          name: r.name,
          channel: r.channel,
          permissionKeys: [...new Set(r.permissionKeys)],
          isSystem: true,
        },
      });
      roleIds.set(r.key, role.id);
    }
    for (const t of bundle.terminology) {
      await tx.tenantTerminology.create({ data: { tenantId, key: t.key, labels: t.labels } });
    }
    for (const m of bundle.masters) {
      const list = await tx.masterList.create({
        data: { tenantId, key: m.key, labels: m.labels, isSystem: true },
      });
      for (const v of m.values) {
        await tx.masterValue.create({
          data: { tenantId, listId: list.id, code: v.code, sortOrder: v.sortOrder, labels: v.labels },
        });
      }
    }
    for (const w of bundle.workflows) {
      await tx.workflowDefinition.create({
        data: {
          tenantId,
          key: w.key,
          version: 1,
          isPublished: true,
          definition: w.definition,
        },
      });
    }
    return roleIds;
  }

  /** Branding of a new organization: template defaults, then the wizard's values. */
  brandingFor(bundle: TemplateBundle, input?: Parameters<typeof mergeBranding>[1]) {
    return mergeBranding(mergeBranding({}, bundle.branding ?? {}), input ?? {});
  }
}

const rolePermissionKeys = (bundle: { roles: { permissionKeys: string[] }[] }): string[] =>
  [...new Set(bundle.roles.flatMap((r) => r.permissionKeys))].sort();

function logUnvalidatedPermissions(templateKey: string, bundle: { roles: { permissionKeys: string[] }[] }): void {
  logger.warn(
    { templateKey, permissionKeys: rolePermissionKeys(bundle) },
    'template role permissionKeys are not validated until the Phase 4 permission catalogue',
  );
}
