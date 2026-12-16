import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { assertExportSize, toCsv } from '../common/export/csv.js';
import { CsvError, csvObjects, parseCsv } from '../common/export/csv-parse.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type {
  RecordCreateRequest,
  RecordDeleteRequest,
  RecordImportRequest,
  RecordUpdateRequest,
  RelationCreateRequest,
} from '../contracts/entities.js';
import { fieldIndex, type FieldError } from '../form-engine/index.js';
import { FormRuntimeService } from '../forms-runtime/form-runtime.service.js';
import { type EntityRecord, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { permissionAllowsChannel } from '../rbac/channel.js';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import {
  type EntityDefinition,
  fromCsvCell,
  recordTitle,
  SCALAR_TYPES,
  searchText,
  toCsvCell,
  uniqueValues,
} from './entity-definition.js';
import { type EntityAction, entityPermissionKey } from './entity-permissions.js';
import { asDefinition } from './entity-studio.service.js';

type In<T extends z.ZodType> = z.output<T>;
export type Published = {
  key: string;
  version: number;
  def: EntityDefinition;
  labels: unknown;
  pluralLabels: unknown;
  icon: string | null;
};
const MAX_IMPORT_ROWS = 2000;

/** Hook of the workflow engine (§4): initial state of a new record. Registered by WorkflowsModule. */
export type RecordWorkflowHook = {
  initialState(tx: Tx, workflowKey: string): Promise<{ version: number; state: string } | null>;
};
export const RECORD_WORKFLOW_HOOK = Symbol('RECORD_WORKFLOW_HOOK');

const conflict = (current: number) =>
  new AppError('CONFLICT', 'The record was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });

const encodeCursor = (u: Date, id: string) => Buffer.from(JSON.stringify([u.toISOString(), id])).toString('base64url');
function decodeCursor(c: string): { u: Date; id: string } {
  try {
    const [u, id] = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as [string, string];
    const d = new Date(u);
    if (Number.isNaN(d.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('bad');
    return { u: d, id };
  } catch {
    throw new AppError('VALIDATION_FAILED', 'Invalid cursor', [{ path: 'cursor', message: 'invalid' }]);
  }
}

/**
 * Records of organization entities (PHASE6_CONTRACT §2). Permission = generated entity.<key>.<action> (checked here:
 * the key depends on the path), with its login channel; scope per permission: OWN = owner, subtree = owner in the
 * reporting subtree OR record node in the node subtree, ORG = all. Data is cleaned + validated by the shared engine,
 * then AJV; unique fields are enforced by entity_record_unique_keys (DB). Audit + outbox on every write.
 */
@Injectable()
export class EntityRecordsService {
  private workflow: RecordWorkflowHook | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly runtime: FormRuntimeService,
    private readonly scope: ScopeService,
    private readonly catalogue: PermissionCatalogueService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Workflow engine registers itself (avoids a module cycle). */
  setWorkflowHook(hook: RecordWorkflowHook): void {
    this.workflow = hook;
  }

  // ───────────────────────────── authorization ─────────────────────────────

  /** 403 FORBIDDEN / CHANNEL_NOT_ALLOWED for entity.<key>.<action>. */
  async need(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    action: EntityAction,
  ): Promise<string> {
    const perm = entityPermissionKey(key, action);
    if (!authz.permissions.has(perm)) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: perm });
    }
    const channel = RequestContext.get()?.channel ?? 'WEB';
    const e = (await this.catalogue.load(auth.tenantId)).byKey.get(perm);
    if (!e || !permissionAllowsChannel(e.channel, channel)) {
      throw new AppError('CHANNEL_NOT_ALLOWED', 'This function is not available on this channel', {
        permission: perm,
        channel,
      });
    }
    return perm;
  }

  async can(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    action: EntityAction,
  ): Promise<boolean> {
    try {
      await this.need(auth, authz, key, action);
      return true;
    } catch {
      return false;
    }
  }

  /** Active entity + its published definition; unknown / draft / inactive → 404. */
  async published(tx: Tx, key: string): Promise<Published> {
    const e = await tx.dynamicEntity.findFirst({ where: { key, status: 'ACTIVE' } });
    if (!e || !e.publishedVersion) throw new AppError('NOT_FOUND', 'Entity not found');
    const v = await tx.dynamicEntityVersion.findFirst({ where: { entityKey: key, version: e.publishedVersion } });
    if (!v) throw new AppError('NOT_FOUND', 'Entity not found');
    return {
      key,
      version: v.version,
      def: asDefinition(v.definition),
      labels: e.labels,
      pluralLabels: e.pluralLabels,
      icon: e.icon,
    };
  }

  /** SQL predicate "record r is visible for this scope". */
  private visibleSql(v: Visible, def: EntityDefinition, alias = 'r'): Prisma.Sql {
    if (v.scope === 'ORG') return Prisma.sql`TRUE`;
    const owner = this.scope.sql(v, Prisma.raw(`${alias}.owner_user_id`));
    if (!def.nodeTreeKey) return owner;
    const node = this.scope.nodeSql(v, def.nodeTreeKey, Prisma.raw(`${alias}.node_id`));
    return Prisma.sql`(${owner} OR (${Prisma.raw(`${alias}.node_id`)} IS NOT NULL AND ${node}))`;
  }

  private async loadVisible(tx: Tx, p: Published, v: Visible, id: string, lock = false): Promise<EntityRecord> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM entity_records r
       WHERE r.id = ${id}::uuid AND r.entity_key = ${p.key} AND r.deleted_at IS NULL AND ${this.visibleSql(v, p.def)}
       ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!rows.length) throw new AppError('NOT_FOUND', 'Record not found');
    return tx.entityRecord.findUniqueOrThrow({ where: { id } });
  }

  /** For other engines (forms, workflow): the record exists, is live and visible with entity.<key>.view. */
  async assertRecordVisible(
    tx: Tx,
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    id: string,
    lock = false,
  ): Promise<EntityRecord> {
    const perm = await this.need(auth, authz, key, 'view');
    const p = await this.published(tx, key);
    return this.loadVisible(tx, p, this.scope.visible(auth, perm), id, lock);
  }

  view(r: EntityRecord) {
    return {
      id: r.id,
      entityKey: r.entityKey,
      entityVersion: r.entityVersion,
      title: r.title,
      data: (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>,
      nodeId: r.nodeId,
      ownerUserId: r.ownerUserId,
      workflowKey: r.workflowKey,
      workflowVersion: r.workflowVersion,
      stateKey: r.stateKey,
      pendingApprovalRequestId: r.pendingApprovalRequestId,
      version: r.version,
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  // ───────────────────────────── reads ─────────────────────────────

  async list(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    q: { state?: string; ownerUserId?: string; nodeId?: string; search?: string; cursor?: string; limit: number },
    filters: Record<string, string>,
  ) {
    const perm = await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      const v = this.scope.visible(auth, perm);
      const conds: Prisma.Sql[] = [
        Prisma.sql`r.entity_key = ${key}`,
        Prisma.sql`r.deleted_at IS NULL`,
        this.visibleSql(v, p.def),
      ];
      if (q.state) conds.push(Prisma.sql`r.state_key = ${q.state}`);
      if (q.ownerUserId) conds.push(Prisma.sql`r.owner_user_id = ${q.ownerUserId}::uuid`);
      if (q.nodeId) conds.push(Prisma.sql`r.node_id = ${q.nodeId}::uuid`);
      if (q.search) conds.push(Prisma.sql`r.search_text @@ plainto_tsquery('simple', ${q.search})`);
      const searchable = new Set(p.def.searchFields);
      for (const [f, val] of Object.entries(filters)) {
        if (!searchable.has(f)) {
          throw new AppError('VALIDATION_FAILED', 'Filter on a field that is not a search field', [
            { path: `f.${f}`, message: 'not filterable' },
          ]);
        }
        conds.push(Prisma.sql`r.data ->> ${f} = ${val}`);
      }
      if (q.cursor) {
        const c = decodeCursor(q.cursor);
        conds.push(Prisma.sql`(r.updated_at, r.id) < (${c.u}, ${c.id}::uuid)`);
      }
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id FROM entity_records r WHERE ${Prisma.join(conds, ' AND ')}
         ORDER BY r.updated_at DESC, r.id DESC LIMIT ${q.limit + 1}`;
      const page = ids.slice(0, q.limit);
      const rows = page.length ? await tx.entityRecord.findMany({ where: { id: { in: page.map((r) => r.id) } } }) : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      const items = page.map((r) => byId.get(r.id)!).filter(Boolean);
      const last = items.at(-1);
      const hasMore = ids.length > q.limit;
      return {
        items: items.map((r) => this.view(r)),
        nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
        hasMore,
      };
    });
  }

  async get(auth: AuthContext, authz: Pick<EffectiveAuthz, 'permissions'>, key: string, id: string) {
    const perm = await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      return this.view(await this.loadVisible(tx, p, this.scope.visible(auth, perm), id));
    });
  }

  // ───────────────────────────── writes ─────────────────────────────

  private async checkNode(tx: Tx, p: Published, v: Visible, nodeId: string | null | undefined) {
    if (nodeId === undefined || nodeId === null) return;
    if (!p.def.nodeTreeKey) {
      throw new AppError('VALIDATION_FAILED', 'This entity is not linked to a hierarchy', [
        { path: 'nodeId', message: 'not allowed' },
      ]);
    }
    const n = await tx.hierarchyNode.findFirst({ where: { id: nodeId, treeKey: p.def.nodeTreeKey, deletedAt: null } });
    if (!n) throw new AppError('VALIDATION_FAILED', 'Unknown node', [{ path: 'nodeId', message: 'unknown node' }]);
    await this.scope.assertNodeVisible(tx, v, p.def.nodeTreeKey, nodeId);
  }

  private async checkOwner(
    tx: Tx,
    p: Published,
    v: Visible,
    auth: AuthContext,
    ownerUserId: string | null | undefined,
  ) {
    if (ownerUserId === undefined || ownerUserId === null || ownerUserId === auth.userId) return;
    if (p.def.ownerMode !== 'ASSIGNED') {
      throw new AppError('VALIDATION_FAILED', 'The owner is the creator for this entity', [
        { path: 'ownerUserId', message: 'not allowed' },
      ]);
    }
    const u = await tx.user.findFirst({ where: { id: ownerUserId, status: 'ACTIVE' }, select: { id: true } });
    if (!u)
      throw new AppError('VALIDATION_FAILED', 'Unknown owner', [
        { path: 'ownerUserId', message: 'unknown or inactive' },
      ]);
    await this.scope.assertVisible(tx, v, ownerUserId, 'Owner');
  }

  /** Writes the unique keys of a record (replacing old ones); a taken value → 400 UNIQUE on that field. */
  private async writeUnique(tx: Tx, tenantId: string, p: Published, recordId: string, data: Record<string, unknown>) {
    const want = uniqueValues(p.def, data);
    await tx.entityRecordUniqueKey.deleteMany({ where: { recordId } });
    if (!want.length) return;
    const taken = await tx.entityRecordUniqueKey.findMany({
      where: { entityKey: p.key, OR: want.map((w) => ({ fieldKey: w.field, valueNorm: w.norm })) },
    });
    if (taken.length) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Some values are already used',
        taken.map((t) => ({ path: t.fieldKey, code: 'UNIQUE', params: {} })),
      );
    }
    try {
      await tx.entityRecordUniqueKey.createMany({
        data: want.map((w) => ({ tenantId, entityKey: p.key, fieldKey: w.field, valueNorm: w.norm, recordId })),
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new AppError('VALIDATION_FAILED', 'Some values are already used', [
          { path: want[0]!.field, code: 'UNIQUE', params: {} },
        ]);
      }
      throw e;
    }
  }

  private async index(tx: Tx, p: Published, id: string, title: string, data: Record<string, unknown>) {
    await tx.$executeRaw`UPDATE entity_records SET search_text = to_tsvector('simple', ${searchText(p.def, title, data)})
      WHERE id = ${id}::uuid`;
  }

  /** Create inside an open tenant transaction (records API, import, forms). */
  async createIn(
    tx: Tx,
    auth: AuthContext,
    p: Published,
    v: Visible,
    input: In<typeof RecordCreateRequest>,
    opts: { audit?: boolean } = {},
  ) {
    await this.checkNode(tx, p, v, input.nodeId);
    await this.checkOwner(tx, p, v, auth, input.ownerUserId);
    const data = await this.runtime.prepare(tx, auth.tenantId, p.def.schema, input.data, {
      data: { userId: auth.userId },
    });
    const title = recordTitle(p.def, data);
    const wf = p.def.workflowKey && this.workflow ? await this.workflow.initialState(tx, p.def.workflowKey) : null;
    const r = await tx.entityRecord.create({
      data: {
        tenantId: auth.tenantId,
        entityKey: p.key,
        entityVersion: p.version,
        title,
        data: data as Prisma.InputJsonValue,
        nodeId: input.nodeId ?? null,
        ownerUserId: input.ownerUserId ?? auth.userId,
        workflowKey: wf ? p.def.workflowKey : null,
        workflowVersion: wf?.version ?? null,
        stateKey: wf?.state ?? null,
        createdBy: auth.userId,
        updatedBy: auth.userId,
      },
    });
    await this.writeUnique(tx, auth.tenantId, p, r.id, data);
    await this.index(tx, p, r.id, title, data);
    if (opts.audit !== false) {
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'entity_record.created',
        entity: `entity_record:${p.key}`,
        entityId: r.id,
        after: { title, entityVersion: p.version },
      });
    }
    await this.outbox.enqueue(tx, {
      tenantId: auth.tenantId,
      aggregateType: 'entity_record',
      aggregateId: r.id,
      eventType: 'entity.record.created',
      payload: { entityKey: p.key, recordId: r.id, ownerUserId: r.ownerUserId, stateKey: r.stateKey },
    });
    return r;
  }

  async create(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    input: In<typeof RecordCreateRequest>,
  ) {
    const perm = await this.need(auth, authz, key, 'create');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      return this.view(await this.createIn(tx, auth, p, this.scope.visible(auth, perm), input));
    });
  }

  async update(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    id: string,
    input: In<typeof RecordUpdateRequest>,
  ) {
    const perm = await this.need(auth, authz, key, 'update');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      const v = this.scope.visible(auth, perm);
      const cur = await this.loadVisible(tx, p, v, id, true);
      if (cur.version !== input.version) throw conflict(cur.version);
      if (cur.pendingApprovalRequestId) {
        throw new AppError('CONFLICT', 'The record is waiting for an approval', {
          reason: 'PENDING_APPROVAL',
          approvalRequestId: cur.pendingApprovalRequestId,
        });
      }
      if (input.nodeId !== undefined) await this.checkNode(tx, p, v, input.nodeId);
      if (input.ownerUserId !== undefined && input.ownerUserId !== cur.ownerUserId) {
        await this.checkOwner(tx, p, v, auth, input.ownerUserId);
      }
      const before = (cur.data && typeof cur.data === 'object' ? cur.data : {}) as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...before };
      for (const [k, val] of Object.entries(input.data ?? {})) {
        if (val === null) delete merged[k];
        else merged[k] = val;
      }
      const data = await this.runtime.prepare(tx, auth.tenantId, p.def.schema, merged, {
        data: { userId: auth.userId, state: cur.stateKey },
      });
      const title = recordTitle(p.def, data);
      const saved = await tx.entityRecord.update({
        where: { id },
        data: {
          data: data as Prisma.InputJsonValue,
          title,
          entityVersion: p.version,
          ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
          ...(input.ownerUserId !== undefined && input.ownerUserId !== null ? { ownerUserId: input.ownerUserId } : {}),
          version: { increment: 1 },
          updatedBy: auth.userId,
          updatedAt: new Date(),
        },
      });
      await this.writeUnique(tx, auth.tenantId, p, id, data);
      await this.index(tx, p, id, title, data);
      const changedKeys = [...new Set([...Object.keys(before), ...Object.keys(data)])].filter(
        (k) => JSON.stringify(before[k]) !== JSON.stringify(data[k]),
      );
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'entity_record.updated',
        entity: `entity_record:${key}`,
        entityId: id,
        before: Object.fromEntries(changedKeys.map((k) => [k, before[k]])),
        after: Object.fromEntries(changedKeys.map((k) => [k, data[k]])),
      });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'entity_record',
        aggregateId: id,
        eventType: 'entity.record.updated',
        payload: { entityKey: key, recordId: id, changed: changedKeys },
      });
      return this.view(saved);
    });
  }

  async remove(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    id: string,
    input: In<typeof RecordDeleteRequest>,
  ) {
    const perm = await this.need(auth, authz, key, 'delete');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      const cur = await this.loadVisible(tx, p, this.scope.visible(auth, perm), id, true);
      if (cur.version !== input.version) throw conflict(cur.version);
      if (cur.pendingApprovalRequestId) {
        throw new AppError('CONFLICT', 'The record is waiting for approval', {
          reason: 'PENDING_APPROVAL',
          approvalRequestId: cur.pendingApprovalRequestId,
        });
      }
      const now = new Date();
      await tx.entityRecord.update({
        where: { id },
        data: { deletedAt: now, updatedAt: now, version: { increment: 1 } },
      });
      await tx.entityRecordUniqueKey.deleteMany({ where: { recordId: id } });
      await tx.entityRelation.updateMany({
        where: { OR: [{ fromRecordId: id }, { toId: id }], deletedAt: null },
        data: { deletedAt: now },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'entity_record.deleted',
        entity: `entity_record:${key}`,
        entityId: id,
        before: { title: cur.title },
        reason: input.reason ?? null,
      });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'entity_record',
        aggregateId: id,
        eventType: 'entity.record.deleted',
        payload: { entityKey: key, recordId: id },
      });
      return { id, deleted: true };
    });
  }

  // ───────────────────────────── relations ─────────────────────────────

  async relations(auth: AuthContext, authz: Pick<EffectiveAuthz, 'permissions'>, key: string, id: string) {
    const perm = await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      await this.loadVisible(tx, p, this.scope.visible(auth, perm), id);
      const rows = await tx.entityRelation.findMany({
        where: { fromRecordId: id, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      return Promise.all(
        rows.map(async (r) => ({
          id: r.id,
          relationKey: r.relationKey,
          target: r.target,
          fromRecordId: r.fromRecordId,
          toId: r.toId,
          toTitle: await this.titleOf(tx, r.target, r.toId),
          createdAt: r.createdAt.toISOString(),
        })),
      );
    });
  }

  private async titleOf(tx: Tx, target: string, id: string): Promise<string | null> {
    if (target === 'customer')
      return (await tx.customer.findFirst({ where: { id, deletedAt: null }, select: { name: true } }))?.name ?? null;
    if (target === 'user') return (await tx.user.findFirst({ where: { id }, select: { name: true } }))?.name ?? null;
    return (
      (await tx.entityRecord.findFirst({ where: { id, entityKey: target, deletedAt: null }, select: { title: true } }))
        ?.title ?? null
    );
  }

  async addRelation(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    id: string,
    input: In<typeof RelationCreateRequest>,
  ) {
    const perm = await this.need(auth, authz, key, 'update');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      await this.loadVisible(tx, p, this.scope.visible(auth, perm), id, true);
      const def = p.def.relations.find((r) => r.key === input.relationKey);
      if (!def)
        throw new AppError('VALIDATION_FAILED', 'Unknown relation', [{ path: 'relationKey', message: 'unknown' }]);
      if ((await this.titleOf(tx, def.target, input.toId)) === null) {
        throw new AppError('VALIDATION_FAILED', 'Unknown target', [{ path: 'toId', message: 'unknown' }]);
      }
      const live = await tx.entityRelation.findMany({
        where: { fromRecordId: id, relationKey: def.key, deletedAt: null },
      });
      if (live.some((r) => r.toId === input.toId))
        throw new AppError('DUPLICATE', 'Already related', { reason: 'RELATION_EXISTS' });
      if (def.cardinality === 'ONE' && live.length) {
        throw new AppError('CONFLICT', 'This relation allows one target', { reason: 'RELATION_EXISTS' });
      }
      const r = await tx.entityRelation.create({
        data: {
          tenantId: auth.tenantId,
          entityKey: key,
          relationKey: def.key,
          fromRecordId: id,
          toId: input.toId,
          target: def.target,
          createdBy: auth.userId,
        },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'entity_record.related',
        entity: `entity_record:${key}`,
        entityId: id,
        after: { relation: def.key, toId: input.toId },
      });
      return {
        id: r.id,
        relationKey: r.relationKey,
        target: r.target,
        fromRecordId: id,
        toId: r.toId,
        toTitle: await this.titleOf(tx, def.target, r.toId),
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async removeRelation(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    id: string,
    relId: string,
  ) {
    const perm = await this.need(auth, authz, key, 'update');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      await this.loadVisible(tx, p, this.scope.visible(auth, perm), id, true);
      const r = await tx.entityRelation.findFirst({ where: { id: relId, fromRecordId: id, deletedAt: null } });
      if (!r) throw new AppError('NOT_FOUND', 'Relation not found');
      await tx.entityRelation.update({ where: { id: relId }, data: { deletedAt: new Date() } });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'entity_record.unrelated',
        entity: `entity_record:${key}`,
        entityId: id,
        before: { relation: r.relationKey, toId: r.toId },
      });
      return { id: relId, deleted: true };
    });
  }

  // ───────────────────────────── CSV ─────────────────────────────

  async exportCsv(auth: AuthContext, authz: Pick<EffectiveAuthz, 'permissions'>, key: string) {
    await this.need(auth, authz, key, 'export');
    const perm = await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const p = await this.published(tx, key);
        const v = this.scope.visible(auth, perm);
        const vis = this.visibleSql(v, p.def);
        const [cnt] = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM entity_records r WHERE r.entity_key = ${key} AND r.deleted_at IS NULL AND ${vis}`;
        assertExportSize(Number(cnt?.n ?? 0), this.config.EXPORT_MAX_ROWS);
        const ids = await tx.$queryRaw<{ id: string }[]>`
          SELECT r.id FROM entity_records r WHERE r.entity_key = ${key} AND r.deleted_at IS NULL AND ${vis}
           ORDER BY r.created_at, r.id`;
        const rows = ids.length
          ? await tx.entityRecord.findMany({
              where: { id: { in: ids.map((i) => i.id) } },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            })
          : [];
        const fields = [...fieldIndex(p.def.schema).values()].filter(
          (f) => SCALAR_TYPES.has(f.type) || f.type !== 'section',
        );
        const headers = ['id', 'title', 'state', 'node_id', 'owner_user_id', ...fields.map((f) => f.key), 'updated_at'];
        const body = toCsv(
          headers,
          rows.map((r) => {
            const d = (r.data ?? {}) as Record<string, unknown>;
            return [
              r.id,
              r.title,
              r.stateKey,
              r.nodeId,
              r.ownerUserId,
              ...fields.map((f) => toCsvCell(d[f.key])),
              r.updatedAt.toISOString(),
            ];
          }),
        );
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'entity_record.exported',
          entity: `entity_record:${key}`,
          metadata: { rows: rows.length },
        });
        return { filename: `${key}-${new Date().toISOString().slice(0, 10)}.csv`, body };
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * CSV import as a data job: every row is validated first (engine + AJV + lookups + unique, also within the file);
   * with dryRun or any error nothing is written and the job keeps the error report. Synchronous for ≤ 2000 rows.
   */
  async importCsv(
    auth: AuthContext,
    authz: Pick<EffectiveAuthz, 'permissions'>,
    key: string,
    input: In<typeof RecordImportRequest>,
  ) {
    const perm = await this.need(auth, authz, key, 'import');
    let table;
    try {
      table = parseCsv(input.csv, { maxRows: MAX_IMPORT_ROWS, maxCells: 320, lowercaseHeader: false });
    } catch (e) {
      if (e instanceof CsvError) throw new AppError('VALIDATION_FAILED', e.message, { reason: e.code });
      throw e;
    }
    const job = await this.prisma.withTenant(auth.tenantId, (tx) =>
      tx.dataJob.create({
        data: {
          tenantId: auth.tenantId,
          kind: 'IMPORT',
          entityKey: key,
          status: 'RUNNING',
          dryRun: input.dryRun,
          createdBy: auth.userId,
        },
      }),
    );
    const errors: { row: number; path: string; code: string }[] = [];
    let created = 0;
    try {
      await this.prisma.withTenant(
        auth.tenantId,
        async (tx) => {
          const p = await this.published(tx, key);
          const v = this.scope.visible(auth, perm);
          const idx = fieldIndex(p.def.schema);
          const unknown = table.header.filter((h) => !idx.has(h) && h !== 'node_id' && h !== 'owner_user_id');
          if (unknown.length) {
            throw new AppError('VALIDATION_FAILED', 'Unknown columns', {
              reason: 'CSV_HEADER',
              unknown,
              expected: [...idx.keys()],
            });
          }
          const rows = csvObjects(table);
          const seen = new Map<string, number>();
          const prepared: { row: number; input: In<typeof RecordCreateRequest> }[] = [];
          for (const [i, r] of rows.entries()) {
            const row = i + 2;
            const data: Record<string, unknown> = {};
            for (const [k, cell] of Object.entries(r)) {
              const f = idx.get(k);
              if (f) {
                const val = fromCsvCell(f, cell);
                if (val !== undefined) data[k] = val;
              }
            }
            const one: In<typeof RecordCreateRequest> = {
              data,
              nodeId: r.node_id?.trim() || undefined,
              ownerUserId: r.owner_user_id?.trim() || undefined,
            };
            try {
              await this.checkNode(tx, p, v, one.nodeId);
              await this.checkOwner(tx, p, v, auth, one.ownerUserId);
              const cleaned = await this.runtime.prepare(tx, auth.tenantId, p.def.schema, data);
              for (const u of uniqueValues(p.def, cleaned)) {
                const k = `${u.field}\u0000${u.norm}`;
                if (seen.has(k)) errors.push({ row, path: u.field, code: 'UNIQUE' });
                seen.set(k, row);
                const taken = await tx.entityRecordUniqueKey.findFirst({
                  where: { entityKey: key, fieldKey: u.field, valueNorm: u.norm },
                });
                if (taken) errors.push({ row, path: u.field, code: 'UNIQUE' });
              }
              prepared.push({ row, input: one });
            } catch (e) {
              if (e instanceof AppError && e.code === 'VALIDATION_FAILED') {
                const d = e.details as (FieldError | { path: string; message?: string })[] | undefined;
                for (const x of Array.isArray(d) ? d : [{ path: '', code: 'INVALID' }]) {
                  errors.push({ row, path: x.path, code: 'code' in x && x.code ? x.code : 'INVALID' });
                }
              } else if (e instanceof AppError && e.code === 'NOT_FOUND') {
                errors.push({ row, path: 'node_id', code: 'NOT_FOUND' });
              } else throw e;
            }
          }
          if (input.dryRun || errors.length) {
            created = errors.length ? 0 : prepared.length;
            return;
          }
          for (const x of prepared) {
            await this.createIn(tx, auth, p, v, x.input, { audit: false });
            created++;
          }
          await this.audit.record(tx, {
            tenantId: auth.tenantId,
            actorUserId: auth.userId,
            action: 'entity_record.imported',
            entity: `entity_record:${key}`,
            entityId: job.id,
            metadata: { rows: rows.length, created },
          });
        },
        { timeoutMs: 120_000 },
      );
    } catch (e) {
      await this.prisma.withTenant(auth.tenantId, (tx) =>
        tx.dataJob.update({
          where: { id: job.id },
          data: {
            status: 'FAILED',
            finishedAt: new Date(),
            result: {
              rows: table.rows.length,
              created: 0,
              errors: [],
              message: e instanceof Error ? e.message : 'failed',
            },
          },
        }),
      );
      throw e;
    }
    const done = await this.prisma.withTenant(auth.tenantId, (tx) =>
      tx.dataJob.update({
        where: { id: job.id },
        data: {
          status: 'DONE',
          dryRun: input.dryRun || errors.length > 0,
          finishedAt: new Date(),
          result: { rows: table.rows.length, created, errors: errors.slice(0, 5000) },
        },
      }),
    );
    return this.jobView(done);
  }

  jobView(j: {
    id: string;
    kind: string;
    entityKey: string;
    status: string;
    dryRun: boolean;
    result: unknown;
    createdBy: string | null;
    createdAt: Date;
    finishedAt: Date | null;
  }) {
    const r = (j.result ?? {}) as {
      rows?: number;
      created?: number;
      errors?: { row: number; path: string; code: string }[];
    };
    return {
      id: j.id,
      kind: j.kind as 'IMPORT' | 'EXPORT',
      entityKey: j.entityKey,
      status: j.status as 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED',
      dryRun: j.dryRun,
      result: { rows: r.rows ?? 0, created: r.created ?? 0, errors: r.errors ?? [] },
      createdBy: j.createdBy,
      createdAt: j.createdAt.toISOString(),
      finishedAt: j.finishedAt?.toISOString() ?? null,
    };
  }

  async job(auth: AuthContext, authz: Pick<EffectiveAuthz, 'permissions'>, key: string, id: string) {
    await this.need(auth, authz, key, 'import');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const j = await tx.dataJob.findFirst({ where: { id, entityKey: key } });
      if (!j || (j.createdBy !== auth.userId && !(await this.can(auth, authz, key, 'export')))) {
        throw new AppError('NOT_FOUND', 'Job not found');
      }
      return this.jobView(j);
    });
  }

  // ───────────────────────────── client definitions ─────────────────────────────

  async publishedList(auth: AuthContext, authz: Pick<EffectiveAuthz, 'permissions'>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const entities = await tx.dynamicEntity.findMany({ where: { status: 'ACTIVE' }, orderBy: { key: 'asc' } });
      const out = [];
      for (const e of entities) {
        if (!(await this.can(auth, authz, e.key, 'view'))) continue;
        out.push(await this.publishedView(tx, auth, authz, e.key));
      }
      return out;
    });
  }

  async publishedOne(auth: AuthContext, authz: Pick<EffectiveAuthz, 'permissions'>, key: string) {
    await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(auth.tenantId, (tx) => this.publishedView(tx, auth, authz, key));
  }

  private async publishedView(tx: Tx, auth: AuthContext, authz: Pick<EffectiveAuthz, 'permissions'>, key: string) {
    const p = await this.published(tx, key);
    const actions = ['view', 'create', 'update', 'delete', 'export', 'import'] as const;
    const can = Object.fromEntries(
      await Promise.all(actions.map(async (a) => [a, await this.can(auth, authz, key, a)] as const)),
    ) as Record<(typeof actions)[number], boolean>;
    return {
      key,
      labels: (p.labels ?? {}) as Record<string, string>,
      pluralLabels: (p.pluralLabels ?? {}) as Record<string, string>,
      icon: p.icon,
      version: p.version,
      definition: p.def,
      can,
    };
  }
}
