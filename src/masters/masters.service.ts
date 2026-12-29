import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { toCsv } from '../common/export/csv.js';
import { CsvError, csvObjects, parseCsv } from '../common/export/csv-parse.js';
import type {
  MasterListCreateRequest,
  MasterListUpdateRequest,
  MasterValueCreateRequest,
  MasterValuesImportRequest,
  MasterValuesReorderRequest,
  MasterValueUpdateRequest,
  VersionedReason,
} from '../contracts/masters.js';
import type { MasterList, MasterValue, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { purposeLimits } from '../visits/purpose-limits.js';
import { purposeErrors } from '../visits/visit-rules.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';

type In<T extends z.ZodType> = z.output<T>;
const labels = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : {});
const conflict = (what: string, current: number) =>
  new AppError('CONFLICT', `The ${what} was changed by someone else. Reload and try again.`, {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });

const VISIT_PURPOSE = 'visit_purpose';
const purposeText = (w: ReturnType<typeof purposeErrors>[number]) =>
  `${w.path.replace('metadata.', '')}: a whole number from ${w.params.min} to ${w.params.max}`;

export const MASTER_CSV_HEADER = [
  'code',
  'label_en',
  'label_hi',
  'label_mr',
  'color',
  'active',
  'sort_order',
  'parent_code',
  'metadata',
];

/**
 * Masters (PHASE6_CONTRACT §1, F.3.6): organization lists and values. Configuration data: every write is audited with
 * its reason, bumps config_version (clients refetch; mobile pulls the `masters` dataset by updated_at) and is
 * optimistic-locked by `version`. Seeded values (`is_system`) can be deactivated but never deleted; a deleted list or
 * value is soft-deleted (history and old records keep resolving their code).
 */
@Injectable()
export class MastersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
  ) {}

  // ───────────────────────────── views ─────────────────────────────

  private listView(l: MasterList, counts: { total: number; active: number }, parentKey: string | null) {
    return {
      id: l.id,
      key: l.key,
      labels: labels(l.labels),
      description: labels(l.description),
      isSystem: l.isSystem,
      allowCustom: l.allowCustom,
      parentListKey: parentKey,
      sortOrder: l.sortOrder,
      valueCount: counts.total,
      activeValueCount: counts.active,
      version: l.version,
      updatedAt: l.updatedAt.toISOString(),
    };
  }

  valueView(v: MasterValue, listKey: string) {
    return {
      id: v.id,
      listKey,
      code: v.code,
      labels: labels(v.labels),
      color: v.color,
      metadata: (v.metadata && typeof v.metadata === 'object' ? v.metadata : {}) as Record<string, unknown>,
      parentValueId: v.parentValueId,
      sortOrder: v.sortOrder,
      active: v.active,
      isSystem: v.isSystem,
      version: v.version,
      updatedAt: v.updatedAt.toISOString(),
    };
  }

  private async counts(tx: Tx, listIds: string[]) {
    if (!listIds.length) return new Map<string, { total: number; active: number }>();
    const rows = await tx.masterValue.groupBy({
      by: ['listId', 'active'],
      where: { listId: { in: listIds }, deletedAt: null },
      _count: { _all: true },
    });
    const out = new Map<string, { total: number; active: number }>();
    for (const r of rows) {
      const c = out.get(r.listId) ?? { total: 0, active: 0 };
      c.total += r._count._all;
      if (r.active) c.active += r._count._all;
      out.set(r.listId, c);
    }
    return out;
  }

  private async requireList(tx: Tx, key: string, lock = false): Promise<MasterList> {
    const l = await tx.masterList.findFirst({ where: { key, deletedAt: null } });
    if (!l) throw new AppError('NOT_FOUND', 'List not found');
    if (lock) await tx.$queryRaw`SELECT id FROM master_lists WHERE id = ${l.id}::uuid FOR UPDATE`;
    return l;
  }

  private async parentKeys(tx: Tx, lists: MasterList[]) {
    const ids = [...new Set(lists.map((l) => l.parentListId).filter((x): x is string => !!x))];
    if (!ids.length) return new Map<string, string>();
    const rows = await tx.masterList.findMany({ where: { id: { in: ids } }, select: { id: true, key: true } });
    return new Map(rows.map((r) => [r.id, r.key]));
  }

  // ───────────────────────────── lists ─────────────────────────────

  async lists(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const lists = await tx.masterList.findMany({
        where: { deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
      });
      const [counts, parents] = await Promise.all([
        this.counts(
          tx,
          lists.map((l) => l.id),
        ),
        this.parentKeys(tx, lists),
      ]);
      return lists.map((l) =>
        this.listView(
          l,
          counts.get(l.id) ?? { total: 0, active: 0 },
          l.parentListId ? (parents.get(l.parentListId) ?? null) : null,
        ),
      );
    });
  }

  async list(auth: AuthContext, key: string) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.detail(tx, key));
  }

  private async detail(tx: Tx, key: string) {
    const l = await this.requireList(tx, key);
    const [values, counts, parents] = await Promise.all([
      tx.masterValue.findMany({
        where: { listId: l.id, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      }),
      this.counts(tx, [l.id]),
      this.parentKeys(tx, [l]),
    ]);
    return {
      ...this.listView(
        l,
        counts.get(l.id) ?? { total: 0, active: 0 },
        l.parentListId ? (parents.get(l.parentListId) ?? null) : null,
      ),
      values: values.map((v) => this.valueView(v, l.key)),
    };
  }

  async createList(auth: AuthContext, input: In<typeof MasterListCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const existing = await tx.masterList.findFirst({ where: { key: input.key } });
      if (existing && !existing.deletedAt)
        throw new AppError('DUPLICATE', 'A list with this key already exists', { key: input.key });
      if (existing) {
        throw new AppError('DUPLICATE', 'This key belonged to a deleted list and cannot be reused', {
          key: input.key,
          reason: 'KEY_RETIRED',
        });
      }
      let parentListId: string | null = null;
      if (input.parentListKey) parentListId = (await this.requireList(tx, input.parentListKey)).id;
      const l = await tx.masterList.create({
        data: {
          tenantId: auth.tenantId,
          key: input.key,
          labels: input.labels,
          description: input.description ?? {},
          allowCustom: input.allowCustom ?? false,
          parentListId,
          sortOrder: input.sortOrder ?? 0,
        },
      });
      await this.changed(tx, auth, 'masters.list_created', 'master_list', l.id, null, { key: l.key }, input.reason);
      return this.detail(tx, l.key);
    });
  }

  async updateList(auth: AuthContext, key: string, input: In<typeof MasterListUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key, true);
      if (l.version !== input.version) throw conflict('list', l.version);
      const data: Prisma.MasterListUpdateInput = { version: { increment: 1 }, updatedAt: new Date() };
      if (input.labels) data.labels = input.labels;
      if (input.description) data.description = input.description;
      if (input.allowCustom !== undefined) data.allowCustom = input.allowCustom;
      if (input.sortOrder !== undefined) data.sortOrder = input.sortOrder;
      await tx.masterList.update({ where: { id: l.id }, data });
      // List labels travel with every value in the mobile `masters` dataset: re-send the values.
      if (input.labels) await tx.masterValue.updateMany({ where: { listId: l.id }, data: { updatedAt: new Date() } });
      await this.changed(
        tx,
        auth,
        'masters.list_updated',
        'master_list',
        l.id,
        { labels: l.labels, allowCustom: l.allowCustom, sortOrder: l.sortOrder },
        { labels: input.labels, allowCustom: input.allowCustom, sortOrder: input.sortOrder },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  async deleteList(auth: AuthContext, key: string, input: In<typeof VersionedReason>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key, true);
      if (l.isSystem) {
        throw new AppError('CONFLICT', 'A system list cannot be deleted; deactivate its values instead', {
          reason: 'SYSTEM_LIST',
        });
      }
      if (l.version !== input.version) throw conflict('list', l.version);
      const children = await tx.masterList.count({ where: { parentListId: l.id, deletedAt: null } });
      if (children) {
        throw new AppError('CONFLICT', 'Other lists depend on this list', {
          reason: 'LIST_IN_USE',
          dependentLists: children,
        });
      }
      // Field options / lookups of entity, form and custom-field schemas (drafts and current versions) (M18).
      const usedBy = await this.schemasUsing(tx, l.key);
      if (usedBy.length) {
        throw new AppError('CONFLICT', 'Forms or entities use this list', { reason: 'LIST_IN_USE', usedBy });
      }
      const now = new Date();
      await tx.masterList.update({
        where: { id: l.id },
        data: { deletedAt: now, updatedAt: now, version: { increment: 1 } },
      });
      // The mobile `masters` dataset reports a value of a deleted list as deleted: bump them so the change is pulled.
      await tx.masterValue.updateMany({ where: { listId: l.id }, data: { updatedAt: now } });
      await this.changed(tx, auth, 'masters.list_deleted', 'master_list', l.id, { key: l.key }, null, input.reason);
      return { id: l.id, key: l.key, deleted: true };
    });
  }

  /**
   * Schemas whose fields use list `key` (`options: "master:<key>"` or `lookup.master`): entity drafts and published
   * definitions, form drafts and current versions, the current custom-field schema of each target.
   */
  private async schemasUsing(tx: Tx, key: string): Promise<{ kind: string; key: string }[]> {
    const opt = `%"master:${key}"%`;
    const look = `%"master": "${key}"%`;
    const rows = await tx.$queryRaw<{ kind: string; key: string }[]>`
      SELECT DISTINCT 'entity' AS kind, e.key FROM dynamic_entities e
        LEFT JOIN dynamic_entity_versions v ON v.entity_key = e.key AND v.version = e.published_version
       WHERE e.draft::text LIKE ${opt} OR e.draft::text LIKE ${look}
          OR v.definition::text LIKE ${opt} OR v.definition::text LIKE ${look}
      UNION
      SELECT DISTINCT 'form' AS kind, f.key FROM form_definitions f
        LEFT JOIN form_versions v ON v.form_key = f.key AND v.version = f.published_version
       WHERE f.draft::text LIKE ${opt} OR f.draft::text LIKE ${look}
          OR v.schema::text LIKE ${opt} OR v.schema::text LIKE ${look}
      UNION
      SELECT DISTINCT 'customFields' AS kind, c.target AS key FROM custom_field_schemas c
       WHERE c.version = (SELECT max(c2.version) FROM custom_field_schemas c2 WHERE c2.target = c.target)
         AND (c.schema::text LIKE ${opt} OR c.schema::text LIKE ${look})
      ORDER BY kind, key LIMIT 50`;
    return rows;
  }

  // ───────────────────────────── values ─────────────────────────────

  async values(auth: AuthContext, key: string, q: { includeInactive: boolean; parentValueId?: string }) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key);
      const rows = await tx.masterValue.findMany({
        where: {
          listId: l.id,
          deletedAt: null,
          ...(q.includeInactive ? {} : { active: true }),
          ...(q.parentValueId ? { parentValueId: q.parentValueId } : {}),
        },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      });
      return rows.map((v) => this.valueView(v, l.key));
    });
  }

  /**
   * Form filling (§11.9, P6-B5): ACTIVE values of a live list for any signed-in user of the organization (masters are
   * configuration, not business data — every phone already pulls all of them). Inactive / deleted values and lists are
   * never returned; `parentValueId` / `parentCode` filter a dependent list (a parent filter on a list without a parent
   * list → 400 parentValueId|parentCode NOT_ALLOWED; an unknown parent code → empty list).
   */
  async options(auth: AuthContext, key: string, q: { parentValueId?: string; parentCode?: string }) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key);
      const parentList = l.parentListId
        ? await tx.masterList.findFirst({ where: { id: l.parentListId }, select: { id: true, key: true } })
        : null;
      if ((q.parentValueId || q.parentCode) && !parentList) {
        throw new AppError('VALIDATION_FAILED', 'This list has no parent list', [
          { path: q.parentValueId ? 'parentValueId' : 'parentCode', code: 'NOT_ALLOWED' },
        ]);
      }
      let parentId: string | null | undefined = q.parentValueId;
      if (!parentId && q.parentCode && parentList) {
        const p = await tx.masterValue.findFirst({
          where: { listId: parentList.id, code: q.parentCode, deletedAt: null },
          select: { id: true },
        });
        parentId = p?.id ?? null;
      }
      const rows =
        parentId === null
          ? []
          : await tx.masterValue.findMany({
              where: { listId: l.id, deletedAt: null, active: true, ...(parentId ? { parentValueId: parentId } : {}) },
              orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
            });
      const parentIds = [...new Set(rows.map((r) => r.parentValueId).filter((x): x is string => !!x))];
      const codes = parentIds.length
        ? new Map(
            (await tx.masterValue.findMany({ where: { id: { in: parentIds } }, select: { id: true, code: true } })).map(
              (p) => [p.id, p.code],
            ),
          )
        : new Map<string, string>();
      return {
        listKey: l.key,
        labels: labels(l.labels),
        parentListKey: parentList?.key ?? null,
        values: rows.map((v) => ({
          id: v.id,
          code: v.code,
          labels: labels(v.labels),
          color: v.color,
          metadata: (v.metadata && typeof v.metadata === 'object' ? v.metadata : {}) as Record<string, unknown>,
          parentValueId: v.parentValueId,
          parentCode: v.parentValueId ? (codes.get(v.parentValueId) ?? null) : null,
          sortOrder: v.sortOrder,
        })),
      };
    });
  }

  private async checkParent(tx: Tx, l: MasterList, parentValueId: string | null | undefined) {
    if (parentValueId === undefined || parentValueId === null) return;
    if (!l.parentListId) {
      throw new AppError('VALIDATION_FAILED', 'This list has no parent list', [
        { path: 'parentValueId', code: 'NOT_ALLOWED' },
      ]);
    }
    const p = await tx.masterValue.findFirst({ where: { id: parentValueId, listId: l.parentListId, deletedAt: null } });
    if (!p) {
      throw new AppError('VALIDATION_FAILED', 'Unknown parent value', [{ path: 'parentValueId', code: 'NOT_FOUND' }]);
    }
  }

  /** P11-C56: the numbers of a visit purpose stay within what a phone can do. */
  private async checkMetadata(tx: Tx, l: MasterList, metadata: Record<string, unknown> | undefined) {
    if (l.key !== VISIT_PURPOSE || !metadata) return;
    const wrong = purposeErrors(metadata, await purposeLimits(tx));
    if (wrong.length) throw new AppError('VALIDATION_FAILED', wrong.map((w) => purposeText(w)).join('; '), wrong);
  }

  async createValue(auth: AuthContext, key: string, input: In<typeof MasterValueCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key, true);
      await this.checkParent(tx, l, input.parentValueId);
      await this.checkMetadata(tx, l, input.metadata);
      const existing = await tx.masterValue.findFirst({ where: { listId: l.id, code: input.code } });
      if (existing && !existing.deletedAt)
        throw new AppError('DUPLICATE', 'A value with this code already exists', { code: input.code });
      const sortOrder =
        input.sortOrder ??
        ((await tx.masterValue.aggregate({ where: { listId: l.id, deletedAt: null }, _max: { sortOrder: true } }))._max
          .sortOrder ?? 0) + 10;
      const data = {
        labels: input.labels,
        color: input.color ?? null,
        metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
        parentValueId: input.parentValueId ?? null,
        sortOrder,
        active: input.active ?? true,
        updatedAt: new Date(),
      };
      // A deleted code comes back (same id: records that stored the code keep resolving it).
      const v = existing
        ? await tx.masterValue.update({
            where: { id: existing.id },
            data: { ...data, deletedAt: null, version: { increment: 1 } },
          })
        : await tx.masterValue.create({ data: { ...data, tenantId: auth.tenantId, listId: l.id, code: input.code } });
      await this.changed(
        tx,
        auth,
        'masters.value_created',
        'master_value',
        v.id,
        null,
        { list: l.key, code: v.code },
        input.reason,
      );
      return this.valueView(v, l.key);
    });
  }

  private async requireValue(tx: Tx, l: MasterList, id: string) {
    const v = await tx.masterValue.findFirst({ where: { id, listId: l.id, deletedAt: null } });
    if (!v) throw new AppError('NOT_FOUND', 'Value not found');
    await tx.$queryRaw`SELECT id FROM master_values WHERE id = ${id}::uuid FOR UPDATE`;
    return v;
  }

  async updateValue(auth: AuthContext, key: string, id: string, input: In<typeof MasterValueUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key);
      const v = await this.requireValue(tx, l, id);
      if (v.version !== input.version) throw conflict('value', v.version);
      if (input.parentValueId !== undefined) await this.checkParent(tx, l, input.parentValueId);
      await this.checkMetadata(tx, l, input.metadata);
      const data: Prisma.MasterValueUpdateInput = { version: { increment: 1 }, updatedAt: new Date() };
      if (input.labels) data.labels = input.labels;
      if (input.color !== undefined) data.color = input.color;
      if (input.metadata) data.metadata = input.metadata as Prisma.InputJsonValue;
      if (input.parentValueId !== undefined) data.parentValueId = input.parentValueId;
      if (input.sortOrder !== undefined) data.sortOrder = input.sortOrder;
      if (input.active !== undefined) data.active = input.active;
      const saved = await tx.masterValue.update({ where: { id }, data });
      await this.changed(
        tx,
        auth,
        input.active === false && v.active ? 'masters.value_deactivated' : 'masters.value_updated',
        'master_value',
        id,
        { labels: v.labels, color: v.color, active: v.active, sortOrder: v.sortOrder },
        { labels: input.labels, color: input.color, active: input.active, sortOrder: input.sortOrder },
        input.reason,
      );
      return this.valueView(saved, l.key);
    });
  }

  async deleteValue(auth: AuthContext, key: string, id: string, input: In<typeof VersionedReason>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key);
      const v = await this.requireValue(tx, l, id);
      if (v.isSystem) {
        throw new AppError('CONFLICT', 'A system value cannot be deleted; deactivate it instead', {
          reason: 'SYSTEM_VALUE',
        });
      }
      if (v.version !== input.version) throw conflict('value', v.version);
      const dependents = await tx.masterValue.count({ where: { parentValueId: id, deletedAt: null } });
      if (dependents) {
        throw new AppError('CONFLICT', 'Values of a dependent list point to this value', {
          reason: 'VALUE_IN_USE',
          dependentValues: dependents,
        });
      }
      const now = new Date();
      await tx.masterValue.update({
        where: { id },
        data: { deletedAt: now, updatedAt: now, version: { increment: 1 } },
      });
      await this.changed(
        tx,
        auth,
        'masters.value_deleted',
        'master_value',
        id,
        { list: l.key, code: v.code },
        null,
        input.reason,
      );
      return { id, code: v.code, deleted: true };
    });
  }

  /** Full order of the list's live values (ids not in the list → 400; missing ids keep their place after the given ones). */
  async reorder(auth: AuthContext, key: string, input: In<typeof MasterValuesReorderRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key, true);
      const live = await tx.masterValue.findMany({
        where: { listId: l.id, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
        select: { id: true },
      });
      const liveIds = new Set(live.map((v) => v.id));
      const unknown = input.ids.filter((id) => !liveIds.has(id));
      if (unknown.length || new Set(input.ids).size !== input.ids.length) {
        throw new AppError('VALIDATION_FAILED', 'Unknown or repeated value ids', [
          { path: 'ids', message: unknown.length ? `unknown: ${unknown.slice(0, 5).join(', ')}` : 'repeated ids' },
        ]);
      }
      const order = [...input.ids, ...live.map((v) => v.id).filter((id) => !input.ids.includes(id))];
      const now = new Date();
      await tx.$executeRaw`
        UPDATE master_values m SET sort_order = o.pos * 10, version = m.version + 1, updated_at = ${now}
          FROM unnest(${order}::uuid[]) WITH ORDINALITY AS o(id, pos)
         WHERE m.id = o.id AND m.sort_order IS DISTINCT FROM o.pos * 10`;
      await this.changed(tx, auth, 'masters.values_reordered', 'master_list', l.id, null, { order }, input.reason);
      return (await this.detail(tx, key)).values;
    });
  }

  // ───────────────────────────── CSV ─────────────────────────────

  async exportCsv(auth: AuthContext, key: string): Promise<{ filename: string; body: string }> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const l = await this.requireList(tx, key);
      const values = await tx.masterValue.findMany({
        where: { listId: l.id, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      });
      const parentIds = [...new Set(values.map((v) => v.parentValueId).filter((x): x is string => !!x))];
      const parents = new Map(
        (parentIds.length ? await tx.masterValue.findMany({ where: { id: { in: parentIds } } }) : []).map((p) => [
          p.id,
          p.code,
        ]),
      );
      const rows = values.map((v) => {
        const lb = labels(v.labels);
        const meta =
          v.metadata && typeof v.metadata === 'object' && Object.keys(v.metadata).length
            ? JSON.stringify(v.metadata)
            : '';
        return [
          v.code,
          lb.en ?? '',
          lb.hi ?? '',
          lb.mr ?? '',
          v.color ?? '',
          v.active ? 'true' : 'false',
          v.sortOrder,
          v.parentValueId ? (parents.get(v.parentValueId) ?? '') : '',
          meta,
        ];
      });
      return { filename: `master-${l.key}.csv`, body: toCsv(MASTER_CSV_HEADER, rows) };
    });
  }

  /**
   * CSV import (upsert by code; the export format). Rows are validated first; with errors nothing is written. dryRun
   * reports what would change. System values keep is_system; a row never deletes anything.
   */
  async importCsv(auth: AuthContext, key: string, input: In<typeof MasterValuesImportRequest>) {
    let table;
    try {
      table = parseCsv(input.csv, { maxRows: 2000, maxCells: MASTER_CSV_HEADER.length + 5 });
    } catch (e) {
      if (e instanceof CsvError) throw new AppError('VALIDATION_FAILED', e.message, [{ path: 'csv', code: e.code }]);
      throw e;
    }
    const missing = ['code', 'label_en'].filter((h) => !table.header.includes(h));
    if (missing.length) {
      throw new AppError(
        'VALIDATION_FAILED',
        'The header row is missing columns',
        missing.map((column) => ({
          path: `header.${column}`,
          code: 'MISSING_COLUMN',
          params: { column, expected: MASTER_CSV_HEADER },
        })),
      );
    }
    const rows = csvObjects(table);
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const l = await this.requireList(tx, key, true);
        const existing = await tx.masterValue.findMany({ where: { listId: l.id } });
        const byCode = new Map(existing.map((v) => [v.code, v]));
        const parentByCode = l.parentListId
          ? new Map(
              (await tx.masterValue.findMany({ where: { listId: l.parentListId, deletedAt: null } })).map((p) => [
                p.code,
                p.id,
              ]),
            )
          : null;
        const errors: { row: number; field: string; code: string; message: string }[] = [];
        const seen = new Set<string>();
        type Plan = { code: string; data: Record<string, unknown>; existing: MasterValue | undefined };
        const plans: Plan[] = [];
        const limits = l.key === VISIT_PURPOSE ? await purposeLimits(tx) : null;
        rows.forEach((r, i) => {
          const row = i + 2;
          const err = (field: string, code: string, message: string) => errors.push({ row, field, code, message });
          const code = (r.code ?? '').trim();
          if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(code)) return err('code', 'INVALID', 'invalid code');
          if (seen.has(code)) return err('code', 'DUPLICATE', 'code repeated in the file');
          seen.add(code);
          const en = (r.label_en ?? '').trim();
          if (!en) return err('label_en', 'REQUIRED', 'English label is required');
          const color = (r.color ?? '').trim();
          if (color && !/^#[0-9A-Fa-f]{6}$/.test(color)) return err('color', 'INVALID', 'expected #RRGGBB');
          const activeRaw = (r.active ?? '').trim().toLowerCase();
          if (activeRaw && !['true', 'false', '1', '0', 'yes', 'no'].includes(activeRaw))
            return err('active', 'INVALID', 'expected true / false');
          const sortRaw = (r.sort_order ?? '').trim();
          if (sortRaw && !/^\d{1,6}$/.test(sortRaw)) return err('sort_order', 'INVALID', 'expected a whole number');
          let metadata: Record<string, unknown> | undefined;
          const metaRaw = (r.metadata ?? '').trim();
          if (metaRaw) {
            try {
              const m: unknown = JSON.parse(metaRaw);
              if (!m || typeof m !== 'object' || Array.isArray(m) || metaRaw.length > 4000) throw new Error('bad');
              metadata = m as Record<string, unknown>;
            } catch {
              return err('metadata', 'INVALID', 'expected a JSON object');
            }
            const [wrong] = limits ? purposeErrors(metadata, limits) : [];
            if (wrong) return err(wrong.path, wrong.code, purposeText(wrong));
          }
          let parentValueId: string | null | undefined;
          const parentCode = (r.parent_code ?? '').trim();
          if (parentCode) {
            if (!parentByCode) return err('parent_code', 'INVALID', 'this list has no parent list');
            parentValueId = parentByCode.get(parentCode);
            if (!parentValueId) return err('parent_code', 'UNKNOWN', 'unknown parent code');
          }
          const lb: Record<string, string> = { en };
          if ((r.label_hi ?? '').trim()) lb.hi = r.label_hi!.trim();
          if ((r.label_mr ?? '').trim()) lb.mr = r.label_mr!.trim();
          const data: Record<string, unknown> = { labels: lb };
          if (color) data.color = color;
          if (activeRaw) data.active = ['true', '1', 'yes'].includes(activeRaw);
          if (sortRaw) data.sortOrder = Number(sortRaw);
          if (metadata) data.metadata = metadata;
          if (parentValueId !== undefined) data.parentValueId = parentValueId;
          plans.push({ code, data, existing: byCode.get(code) });
        });
        let created = 0;
        let updated = 0;
        let unchanged = 0;
        const now = new Date();
        let nextSort = Math.max(0, ...existing.filter((v) => !v.deletedAt).map((v) => v.sortOrder)) + 10;
        for (const p of plans) {
          const e = p.existing;
          const live = e && !e.deletedAt;
          if (live && sameValue(e, p.data)) {
            unchanged++;
            continue;
          }
          if (live) updated++;
          else created++;
          if (input.dryRun || errors.length) continue;
          if (e) {
            await tx.masterValue.update({
              where: { id: e.id },
              data: {
                ...(p.data as Prisma.MasterValueUpdateInput),
                deletedAt: null,
                version: { increment: 1 },
                updatedAt: now,
              },
            });
          } else {
            await tx.masterValue.create({
              data: {
                tenantId: auth.tenantId,
                listId: l.id,
                code: p.code,
                labels: p.data.labels as Prisma.InputJsonValue,
                color: (p.data.color as string | undefined) ?? null,
                active: (p.data.active as boolean | undefined) ?? true,
                sortOrder: (p.data.sortOrder as number | undefined) ?? (nextSort += 10),
                metadata: p.data.metadata ?? {},
                parentValueId: (p.data.parentValueId as string | undefined) ?? null,
              },
            });
          }
        }
        if (!input.dryRun && !errors.length && created + updated > 0) {
          await this.changed(
            tx,
            auth,
            'masters.values_imported',
            'master_list',
            l.id,
            null,
            { created, updated },
            input.reason,
          );
        }
        return { dryRun: input.dryRun || errors.length > 0, rows: rows.length, created, updated, unchanged, errors };
      },
      { timeoutMs: 60_000 },
    );
  }

  // ───────────────────────────── shared ─────────────────────────────

  private async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    entity: string,
    entityId: string,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity,
      entityId,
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

  /** Allowed codes of a list (live + active), for form option validation (`master:<listKey>`). */
  async activeCodes(tx: Tx, listKey: string): Promise<string[] | undefined> {
    const l = await tx.masterList.findFirst({ where: { key: listKey, deletedAt: null }, select: { id: true } });
    if (!l) return undefined;
    const rows = await tx.masterValue.findMany({
      where: { listId: l.id, deletedAt: null, active: true },
      select: { code: true },
    });
    return rows.map((r) => r.code);
  }
}

function sameValue(e: MasterValue, d: Record<string, unknown>): boolean {
  const eq = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (!eq(e.labels, d.labels)) return false;
  if ('color' in d && !eq(e.color, d.color)) return false;
  if ('active' in d && e.active !== d.active) return false;
  if ('sortOrder' in d && e.sortOrder !== d.sortOrder) return false;
  if ('metadata' in d && !eq(e.metadata, d.metadata)) return false;
  if ('parentValueId' in d && !eq(e.parentValueId, d.parentValueId)) return false;
  return true;
}
