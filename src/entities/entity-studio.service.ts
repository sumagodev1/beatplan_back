import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  EntityCreateRequest,
  EntityDefinitionInput,
  EntityPublishRequest,
  EntityStatusRequest,
  EntityUpdateRequest,
} from '../contracts/entities.js';
import { FormRuntimeService, CORE_LOOKUP_TARGETS } from '../forms-runtime/form-runtime.service.js';
import type { DynamicEntity, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { AuthzService } from '../rbac/authz.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import {
  breakingChanges,
  definitionIssues,
  diffDefinitions,
  EMPTY_DEFINITION,
  type EntityDefinition,
} from './entity-definition.js';
import { entityPermissionRows, ENTITY_MODULE } from './entity-permissions.js';

type In<T extends z.ZodType> = z.output<T>;
export const ENTITY_LIMIT_KEY = 'max_custom_entities';
const labels = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : {});
const conflict = (current: number) =>
  new AppError('CONFLICT', 'The entity was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });

export function asDefinition(v: unknown): EntityDefinition {
  const d = (v && typeof v === 'object' ? v : {}) as Partial<EntityDefinition>;
  return {
    ...EMPTY_DEFINITION,
    ...d,
    schema: d.schema ?? EMPTY_DEFINITION.schema,
    searchFields: d.searchFields ?? [],
    listColumns: d.listColumns ?? [],
    relations: d.relations ?? [],
    ownerMode: d.ownerMode ?? 'CREATOR',
  };
}

/**
 * Entity Studio (PHASE6_CONTRACT §2): organization-defined entities, edited as a draft and published as immutable
 * versions (append-only). First publish activates the entity and generates its permissions (tenant_permissions,
 * entity.<key>.<action>); every definition change is audited with its reason and bumps config_version.
 */
@Injectable()
export class EntityStudioService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly config: TenantConfigService,
    private readonly runtime: FormRuntimeService,
    private readonly authz: AuthzService,
    private readonly catalogue: PermissionCatalogueService,
    private readonly entitlements: EntitlementService,
  ) {}

  private async counts(tx: Tx, keys: string[]) {
    if (!keys.length) return new Map<string, number>();
    const rows = await tx.entityRecord.groupBy({
      by: ['entityKey'],
      where: { entityKey: { in: keys }, deletedAt: null },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.entityKey, r._count._all]));
  }

  private summary(e: DynamicEntity, recordCount: number) {
    return {
      id: e.id,
      key: e.key,
      labels: labels(e.labels),
      pluralLabels: labels(e.pluralLabels),
      icon: e.icon,
      status: e.status,
      publishedVersion: e.publishedVersion,
      hasDraftChanges: e.draftDirty,
      recordCount,
      version: e.version,
      updatedAt: e.updatedAt.toISOString(),
    };
  }

  async list(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.dynamicEntity.findMany({ orderBy: { key: 'asc' } });
      const counts = await this.counts(
        tx,
        rows.map((r) => r.key),
      );
      return rows.map((r) => this.summary(r, counts.get(r.key) ?? 0));
    });
  }

  private async require(tx: Tx, key: string, lock = false): Promise<DynamicEntity> {
    const e = await tx.dynamicEntity.findFirst({ where: { key } });
    if (!e) throw new AppError('NOT_FOUND', 'Entity not found');
    if (lock) await tx.$queryRaw`SELECT id FROM dynamic_entities WHERE id = ${e.id}::uuid FOR UPDATE`;
    return e;
  }

  async get(auth: AuthContext, key: string) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.detail(tx, key));
  }

  private async detail(tx: Tx, key: string) {
    const e = await this.require(tx, key);
    const [versions, counts, perms] = await Promise.all([
      tx.dynamicEntityVersion.findMany({ where: { entityKey: key }, orderBy: { version: 'desc' } }),
      this.counts(tx, [key]),
      tx.tenantPermission.findMany({ where: { entityKey: key }, orderBy: { sortOrder: 'asc' } }),
    ]);
    const published = versions.find((v) => v.version === e.publishedVersion);
    return {
      ...this.summary(e, counts.get(key) ?? 0),
      draft: e.draft,
      published: published?.definition ?? null,
      versions: versions.map((v) => ({
        version: v.version,
        publishedAt: v.publishedAt.toISOString(),
        publishedBy: v.publishedBy,
        reason: v.reason,
      })),
      permissions: perms.filter((p) => p.isActive).map((p) => ({ key: p.key, channel: p.channel })),
    };
  }

  /** Save-time checks of a definition: form schema (engine + masters / lookups), references, trees, workflow. */
  private async checkDefinition(
    tx: Tx,
    key: string,
    input: In<typeof EntityDefinitionInput>,
  ): Promise<EntityDefinition> {
    const schema = await this.runtime.checkOrThrow(tx, input.schema, 'definition.schema');
    const d: EntityDefinition = {
      schema,
      ...(input.titleTemplate ? { titleTemplate: input.titleTemplate } : {}),
      searchFields: input.searchFields,
      listColumns: input.listColumns,
      relations: input.relations.map((r) => ({ ...r, labels: labels(r.labels) })),
      workflowKey: input.workflowKey ?? null,
      nodeTreeKey: input.nodeTreeKey ?? null,
      ownerMode: input.ownerMode,
    };
    const issues = definitionIssues(d).map((i) => ({ ...i, path: `definition.${i.path}` }));
    for (const [i, r] of d.relations.entries()) {
      if (CORE_LOOKUP_TARGETS.has(r.target) || r.target === key) continue;
      if (!(await tx.dynamicEntity.findFirst({ where: { key: r.target }, select: { id: true } }))) {
        issues.push({
          path: `definition.relations.${i}.target`,
          code: 'ENTITY_NOT_FOUND',
          params: { entity: r.target },
        });
      }
    }
    if (d.nodeTreeKey && !(await tx.hierarchyTree.findFirst({ where: { key: d.nodeTreeKey }, select: { id: true } }))) {
      issues.push({ path: 'definition.nodeTreeKey', code: 'TREE_NOT_FOUND', params: { tree: d.nodeTreeKey } });
    }
    if (
      d.workflowKey &&
      !(await tx.workflowDefinition.findFirst({ where: { key: d.workflowKey }, select: { id: true } }))
    ) {
      issues.push({ path: 'definition.workflowKey', code: 'WORKFLOW_NOT_FOUND', params: { workflow: d.workflowKey } });
    }
    if (issues.length) throw new AppError('VALIDATION_FAILED', 'The entity definition has errors', issues);
    return d;
  }

  async create(auth: AuthContext, input: In<typeof EntityCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (await tx.dynamicEntity.findFirst({ where: { key: input.key }, select: { id: true } })) {
        throw new AppError('DUPLICATE', 'An entity with this key already exists', { key: input.key });
      }
      if (CORE_LOOKUP_TARGETS.has(input.key)) {
        throw new AppError('VALIDATION_FAILED', 'This key is reserved', [{ path: 'key', code: 'RESERVED_KEY' }]);
      }
      const used = await tx.dynamicEntity.count();
      await this.entitlements.assertWithinLimit(auth.tenantId, ENTITY_LIMIT_KEY, used, 1);
      const def = input.definition ? await this.checkDefinition(tx, input.key, input.definition) : EMPTY_DEFINITION;
      const e = await tx.dynamicEntity.create({
        data: {
          tenantId: auth.tenantId,
          key: input.key,
          labels: input.labels,
          pluralLabels: input.pluralLabels,
          icon: input.icon ?? null,
          draft: def as unknown as Prisma.InputJsonValue,
          createdBy: auth.userId,
        },
      });
      await this.changed(tx, auth, 'entity.created', e.id, null, { key: e.key }, input.reason);
      return this.detail(tx, e.key);
    });
  }

  async update(auth: AuthContext, key: string, input: In<typeof EntityUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const e = await this.require(tx, key, true);
      if (e.version !== input.version) throw conflict(e.version);
      const data: Prisma.DynamicEntityUpdateInput = { version: { increment: 1 }, updatedAt: new Date() };
      if (input.labels) data.labels = input.labels;
      if (input.pluralLabels) data.pluralLabels = input.pluralLabels;
      if (input.icon !== undefined) data.icon = input.icon;
      if (input.definition) {
        data.draft = (await this.checkDefinition(tx, key, input.definition)) as unknown as Prisma.InputJsonValue;
        data.draftDirty = true;
      }
      await tx.dynamicEntity.update({ where: { id: e.id }, data });
      if (input.pluralLabels) await this.relabelPermissions(tx, key, input.pluralLabels);
      await this.changed(
        tx,
        auth,
        'entity.draft_saved',
        e.id,
        { labels: e.labels, pluralLabels: e.pluralLabels, draft: input.definition ? e.draft : undefined },
        { labels: input.labels, pluralLabels: input.pluralLabels, draft: data.draft },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  private async relabelPermissions(tx: Tx, key: string, plural: Record<string, string | undefined>) {
    for (const p of entityPermissionRows(key, plural)) {
      await tx.tenantPermission.updateMany({
        where: { key: p.key },
        data: { labels: p.labels, updatedAt: new Date() },
      });
    }
  }

  /**
   * Publishes the draft as version n+1 (dry run = diff + impact only). Breaking changes on an entity with records need
   * acceptBreaking (409 BREAKING_CHANGES otherwise). First publish: status ACTIVE + generated permissions.
   */
  async publish(auth: AuthContext, key: string, input: In<typeof EntityPublishRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const e = await this.require(tx, key, true);
      if (e.version !== input.version) throw conflict(e.version);
      const draft = asDefinition(e.draft);
      if (!draft.schema.fields.length) {
        throw new AppError('VALIDATION_FAILED', 'Add at least one field before publishing', [
          { path: 'definition.schema.fields', code: 'REQUIRED' },
        ]);
      }
      // Re-check at publish: lists / entities / trees referenced by the draft may have changed since it was saved.
      await this.checkDefinition(tx, key, draft);
      const prev = e.publishedVersion
        ? await tx.dynamicEntityVersion.findFirst({ where: { entityKey: key, version: e.publishedVersion } })
        : null;
      const from = prev ? asDefinition(prev.definition) : null;
      const records = await tx.entityRecord.count({ where: { entityKey: key, deletedAt: null } });
      const diff = diffDefinitions(from, draft);
      const breaking = breakingChanges(diff, draft, records > 0);
      const last = await tx.dynamicEntityVersion.aggregate({ where: { entityKey: key }, _max: { version: true } });
      const toVersion = (last._max.version ?? 0) + 1;
      const result = {
        dryRun: input.dryRun,
        fromVersion: e.publishedVersion,
        toVersion,
        diff,
        breaking,
        impact: { records, recordsOnOlderVersions: records },
      };
      if (input.dryRun) return result;
      if (breaking.length && !input.acceptBreaking) {
        throw new AppError('CONFLICT', 'The new version has breaking changes; confirm them to publish', {
          reason: 'BREAKING_CHANGES',
          breaking,
        });
      }
      await tx.dynamicEntityVersion.create({
        data: {
          tenantId: auth.tenantId,
          entityId: e.id,
          entityKey: key,
          version: toVersion,
          definition: draft as unknown as Prisma.InputJsonValue,
          publishedBy: auth.userId,
          reason: input.reason,
        },
      });
      const first = e.status === 'DRAFT';
      const saved = await tx.dynamicEntity.update({
        where: { id: e.id },
        data: {
          publishedVersion: toVersion,
          draftDirty: false,
          status: first ? 'ACTIVE' : e.status,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      if (first) await this.generatePermissions(tx, auth.tenantId, key, labels(e.pluralLabels), true);
      await this.changed(
        tx,
        auth,
        'entity.published',
        e.id,
        { version: e.publishedVersion },
        { version: toVersion, diff, breaking },
        input.reason,
      );
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'dynamic_entity',
        aggregateId: e.id,
        eventType: 'entity.published',
        payload: { key, version: toVersion, breaking: breaking.length > 0 },
      });
      return { ...result, entity: this.summary(saved, records) };
    });
  }

  private async generatePermissions(
    tx: Tx,
    tenantId: string,
    key: string,
    plural: Record<string, string>,
    active: boolean,
  ) {
    for (const p of entityPermissionRows(key, plural)) {
      await tx.tenantPermission.upsert({
        where: { tenantId_key: { tenantId, key: p.key } },
        create: {
          tenantId,
          key: p.key,
          entityKey: key,
          action: p.action,
          labels: p.labels,
          channel: p.channel,
          sensitive: p.sensitive,
          sortOrder: p.sortOrder,
          moduleKey: ENTITY_MODULE,
          isActive: active,
        },
        update: { isActive: active, updatedAt: new Date() },
      });
    }
    await this.authz.bump(tx, tenantId);
    this.catalogue.invalidate(tenantId);
  }

  async setStatus(auth: AuthContext, key: string, active: boolean, input: In<typeof EntityStatusRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const e = await this.require(tx, key, true);
      if (e.version !== input.version) throw conflict(e.version);
      if (active && !e.publishedVersion) {
        throw new AppError('CONFLICT', 'Publish the entity first', { reason: 'NOT_PUBLISHED' });
      }
      const status = active ? 'ACTIVE' : 'INACTIVE';
      if (e.status === status)
        throw new AppError('CONFLICT', `The entity is already ${status}`, { reason: 'NO_CHANGE' });
      await tx.dynamicEntity.update({
        where: { id: e.id },
        data: { status, version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.generatePermissions(tx, auth.tenantId, key, labels(e.pluralLabels), active);
      await this.changed(
        tx,
        auth,
        active ? 'entity.activated' : 'entity.deactivated',
        e.id,
        { status: e.status },
        { status },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  private async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    id: string,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity: 'dynamic_entity',
      entityId: id,
      before,
      after,
      reason,
    });
    await this.config.bump(tx, auth.tenantId, {
      changeType: action,
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
  }
}
