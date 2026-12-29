import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid } from '../common/errors/app-error.js';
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
import { type EngineContext, fieldIndex, type FieldError } from '../form-engine/index.js';
import {
  exprContext,
  FormRuntimeService,
  type LookupVisibility,
  tenantToday,
} from '../forms-runtime/form-runtime.service.js';
import { type EntityRecord, Prisma } from '../generated/prisma/client.js';
import { fileIdsInValues } from '../files/content.js';
import { FilesService } from '../files/files.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { permissionAllowsChannel } from '../rbac/channel.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { ScopeService, seesAll, type Visible } from '../rbac/scope.service.js';
import {
  type EntityDefinition,
  fromCsvCell,
  lockClosure,
  lockedCategoriesOf,
  recordTitle,
  searchText,
  toCsvCell,
  uniqueValues,
} from './entity-definition.js';
import { ENTITY_MODULE, type EntityAction, entityPermissionKey } from './entity-permissions.js';
import { asDefinition } from './entity-studio.service.js';
import { publishedWorkflowView } from '../workflows/workflow-spec.js';
import { formatNumber, periodKey } from './auto-number.js';

/** READ_ONLY params.reason of an auto-numbered field (§11.9). */
const AUTO_NUMBER_REASON = 'AUTO_NUMBER';
/** Server-locked keys of a create: the auto-numbered field (client values → 400 READ_ONLY reason AUTO_NUMBER). */
const autoLocked = (d: EntityDefinition): ReadonlyMap<string, string> | undefined =>
  d.autoNumber ? new Map([[d.autoNumber.field, AUTO_NUMBER_REASON]]) : undefined;

type In<T extends z.ZodType> = z.output<T>;
/** The caller's effective permissions (+ authz version: catalogue cache key, L5). */
type Authz = Pick<EffectiveAuthz, 'permissions'> & { authzVersion?: number };
export type Published = {
  key: string;
  version: number;
  def: EntityDefinition;
  labels: unknown;
  pluralLabels: unknown;
  icon: string | null;
};
const MAX_IMPORT_ROWS = 2000;

/** Hook of the workflow engine (§4): initial state of a new record, category of a state. Registered by WorkflowsModule. */
export type RecordWorkflowHook = {
  initialState(tx: Tx, workflowKey: string): Promise<{ version: number; state: string } | null>;
  stateCategory(tx: Tx, workflowKey: string, version: number, state: string | null): Promise<string | null>;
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
    throw invalid('Invalid cursor', [{ path: 'cursor', code: 'INVALID' }]);
  }
}

// ───────────────────────────── Phase 10: server-side sort (PHASE10_CONTRACT §7.2) ─────────────────────────────

/** Field types a records list can be sorted by, and how their JSON value is compared. */
const SORT_CAST: Record<string, 'text' | 'numeric' | 'timestamptz' | 'date'> = {
  text: 'text',
  qr: 'text',
  dropdown: 'text',
  radio: 'text',
  number: 'numeric',
  decimal: 'numeric',
  currency: 'numeric',
  rating: 'numeric',
  date: 'date',
  datetime: 'timestamptz',
};
export type SortSpec = {
  key: string;
  order: 'asc' | 'desc';
  cast: 'text' | 'numeric' | 'timestamptz' | 'date';
  expr: Prisma.Sql;
};

/** Sort key + order → SQL expression over `r` (400 NOT_SORTABLE for an unknown / non-sortable field). */
export function sortSpec(def: EntityDefinition, sort = 'updatedAt', order: 'asc' | 'desc' = 'desc'): SortSpec {
  if (sort === 'updatedAt') return { key: sort, order, cast: 'timestamptz', expr: Prisma.sql`r.updated_at` };
  if (sort === 'createdAt') return { key: sort, order, cast: 'timestamptz', expr: Prisma.sql`r.created_at` };
  if (sort === 'status') return { key: sort, order, cast: 'text', expr: Prisma.sql`r.state_key` };
  // top-level fields only (a field inside a repeat / section has no single value)
  const f = def.schema.fields.find((x) => x.key === sort);
  const cast = f ? SORT_CAST[f.type] : undefined;
  if (!f || !cast) throw invalid('This field cannot be sorted', [{ path: 'sort', code: 'NOT_SORTABLE' }]);
  const raw = Prisma.sql`(r.data ->> ${sort})`;
  // a value that does not parse as the field type sorts as empty (never a query error). Review L1: `[.]`, not `\.`
  // (a tagged template drops the backslash); dates / times are also checked with pg_input_is_valid (2027-02-31).
  const expr =
    cast === 'text'
      ? Prisma.sql`NULLIF(${raw}, '')`
      : cast === 'numeric'
        ? Prisma.sql`(CASE WHEN ${raw} ~ '^-?[0-9]+([.][0-9]+)?$' THEN ${raw}::numeric END)`
        : cast === 'date'
          ? Prisma.sql`(CASE WHEN ${raw} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(${raw}, 'date') THEN ${raw}::date END)`
          : Prisma.sql`(CASE WHEN ${raw} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' AND pg_input_is_valid(${raw}, 'timestamptz') THEN ${raw}::timestamptz END)`;
  return { key: sort, order, cast, expr };
}

type SortCursor = { n: boolean; v: string | null; id: string };
/** Whether a cursor value casts to the sort type (the same forms the sort expression accepts). */
function castable(cast: SortSpec['cast'], v: string): boolean {
  if (cast === 'text') return true;
  if (cast === 'numeric') return /^-?[0-9]+([.][0-9]+)?$/.test(v);
  if (cast === 'date') {
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }
  // timestamptz::text ("2027-01-10 09:00:00.123+05:30", offset possibly "+00") or ISO from the data
  const m =
    /^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,6})?)?)(Z|[+-][0-9]{2}(:?[0-9]{2})?)?$/.exec(
      v,
    );
  if (!m) return false;
  const off = m[5] === undefined ? 'Z' : /^[+-][0-9]{2}$/.test(m[5]) ? `${m[5]}:00` : m[5];
  const t = Date.parse(`${m[1]}T${m[2]}${off}`);
  return !Number.isNaN(t) && castable('date', m[1]!);
}
export function encodeSortCursor(s: SortSpec, n: boolean, v: string | null, id: string): string {
  return 's.' + Buffer.from(JSON.stringify([s.key, s.order, n, v, id])).toString('base64url');
}
export function decodeSortCursor(c: string, s: SortSpec): SortCursor {
  try {
    if (!c.startsWith('s.')) throw new Error('bad');
    const [k, o, n, v, id] = JSON.parse(Buffer.from(c.slice(2), 'base64url').toString('utf8')) as unknown[];
    if (k !== s.key || o !== s.order || typeof n !== 'boolean') throw new Error('bad');
    if (!(v === null || typeof v === 'string') || typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))
      throw new Error('bad');
    if (!n && v === null) throw new Error('bad');
    // review L2: the value must cast to the sort type (a hand-edited cursor is a 400, never a query error)
    if (typeof v === 'string' && !castable(s.cast, v)) throw new Error('bad');
    return { n, v, id };
  } catch {
    throw invalid('Invalid cursor', [{ path: 'cursor', code: 'INVALID' }]);
  }
}
/** Keyset predicate "after the cursor row" for ORDER BY (expr IS NULL) ASC, expr <order>, id <order>. */
export function sortAfter(s: SortSpec, c: SortCursor): Prisma.Sql {
  const cmp = Prisma.raw(s.order === 'asc' ? '>' : '<');
  const id = Prisma.sql`r.id ${cmp} ${c.id}::uuid`;
  if (c.n) return Prisma.sql`(${s.expr} IS NULL AND ${id})`;
  const v = Prisma.sql`${c.v}::${Prisma.raw(s.cast)}`;
  return Prisma.sql`(${s.expr} IS NULL OR ${s.expr} ${cmp} ${v} OR (${s.expr} = ${v} AND ${id}))`;
}

/**
 * Records of organization entities (PHASE6_CONTRACT §2). Permission = generated entity.<key>.<action> (checked here:
 * the key depends on the path), with its login channel; scope per permission: OWN = owner, subtree = owner in the
 * reporting subtree OR record node in the node subtree, ORG = all. Data is cleaned + validated by the shared engine,
 * then AJV; unique fields are enforced by entity_record_unique_keys (DB). Audit + outbox on every write.
 */
/** List / export filters and sort (RecordListQuery without paging). */
export type RecordFilterQuery = {
  state?: string;
  ownerUserId?: string;
  nodeId?: string;
  search?: string;
  ids?: string[];
  nearLat?: number;
  nearLng?: number;
  radiusM?: number;
  sort?: string;
  order?: 'asc' | 'desc';
};

@Injectable()
export class EntityRecordsService implements OnModuleInit {
  private workflow: RecordWorkflowHook | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly runtime: FormRuntimeService,
    private readonly scope: ScopeService,
    private readonly catalogue: PermissionCatalogueService,
    private readonly gates: GatesService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly files?: FilesService,
  ) {}

  /**
   * Phase 10: files of a record (photo / file / signature values, workflow evidence) follow the record exactly as the
   * web does (security audit L1 / L3 / L4): reading needs entity.<key>.view with its login channel and the record in
   * that permission's data scope (the uploader keeps their own file — FilesService); attaching needs entity.<key>.update
   * in scope on an editable record not waiting for an approval; the entity module must be on.
   */
  onModuleInit(): void {
    this.files?.parents.register({
      type: 'entity_record',
      module: ENTITY_MODULE,
      visible: (tx, auth, list) => this.recordsFor(tx, auth, list, 'view'),
      canAttach: async (tx, auth, id) => {
        if (!(await this.recordsFor(tx, auth, [id], 'update')).has(id)) return false;
        const r = await tx.entityRecord.findUniqueOrThrow({ where: { id } });
        try {
          this.assertNotPending(r);
          await this.assertEditable(tx, await this.published(tx, r.entityKey), r);
          return true;
        } catch {
          return false;
        }
      },
    });
  }

  /**
   * SQL "record `alias` is visible to the request's caller for `action`" over the given entity keys (permission held
   * with its channel, published entity, data scope); FALSE when none. Permissions = the request's per-permission scopes.
   */
  async visibleAmong(tx: Tx, auth: AuthContext, keys: readonly string[], action: EntityAction, alias = 'r') {
    const scopes = RequestContext.get()?.scopes;
    if (!scopes) return Prisma.sql`FALSE`;
    const authz: Authz = { permissions: new Set(scopes.keys()) };
    const parts: Prisma.Sql[] = [];
    for (const key of [...new Set(keys)]) {
      if (!(await this.can(auth, authz, key, action))) continue;
      let p: Published;
      try {
        p = await this.published(tx, key);
      } catch {
        continue;
      }
      const v = this.scope.visible(auth, entityPermissionKey(key, action));
      parts.push(Prisma.sql`(${Prisma.raw(alias)}.entity_key = ${key} AND ${this.visibleSql(v, p.def, alias)})`);
    }
    return parts.length ? Prisma.sql`(${Prisma.join(parts, ' OR ')})` : Prisma.sql`FALSE`;
  }

  /** Records among `list` the caller reaches for `action` (the web rule; outside a request: none). */
  private async recordsFor(tx: Tx, auth: AuthContext, list: string[], action: EntityAction): Promise<Set<string>> {
    if (!list.length) return new Set();
    const keys = (
      await tx.entityRecord.findMany({
        where: { id: { in: list }, deletedAt: null },
        select: { entityKey: true },
        distinct: ['entityKey'],
      })
    ).map((r) => r.entityKey);
    if (!keys.length) return new Set();
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id::text FROM entity_records r
       WHERE r.id = ANY(${list}::uuid[]) AND r.deleted_at IS NULL
         AND ${await this.visibleAmong(tx, auth, keys, action)}`;
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Phase 10: file ids in the record's photo / file / signature values are linked to the record (access then follows
   * the record). Each newly named file must be of this organization, owned by the writer (or already on this record),
   * of a purpose that may belong to a record, and — online — finished (READY); offline (phone sync) an id not uploaded
   * yet becomes a PENDING_UPLOAD reference of the writer, as for form submissions.
   */
  /**
   * File ids given as workflow evidence of the record (transition photos / signature, security audit M3): they stay on
   * the record for good — never accepted as field values, never detached by an edit.
   */
  private async evidenceIds(tx: Tx, recordId: string): Promise<Set<string>> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT lower(x.v) AS id FROM workflow_transitions_log l,
             LATERAL jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(l.evidence -> 'photos') = 'array' THEN l.evidence -> 'photos' ELSE '[]'::jsonb END
               || CASE WHEN jsonb_typeof(l.evidence -> 'signature') = 'string'
                       THEN jsonb_build_array(l.evidence -> 'signature') ELSE '[]'::jsonb END) x(v)
       WHERE l.record_id = ${recordId}::uuid`;
    return new Set(rows.map((r) => r.id));
  }

  /** Review M5: the file ids the record's values name (the orphan clean-up keeps them while the record lives). */
  private async keepFileRefs(tx: Tx, tenantId: string, recordId: string, ids: readonly string[]) {
    await tx.entityRecordFile.deleteMany({
      where: { recordId, ...(ids.length ? { fileId: { notIn: [...ids] } } : {}) },
    });
    if (ids.length)
      await tx.entityRecordFile.createMany({
        data: ids.map((fileId) => ({ tenantId, recordId, fileId })),
        skipDuplicates: true,
      });
  }

  private async linkFiles(tx: Tx, auth: AuthContext, recordId: string, ids: string[], offline: boolean) {
    if (!this.files || !ids.length) return;
    const rows = await tx.fileMetadata.findMany({ where: { id: { in: ids } } });
    const by = new Map(rows.map((f) => [f.id, f]));
    const evidence = await this.evidenceIds(tx, recordId);
    for (const id of ids) {
      if (evidence.has(id))
        throw invalid('Workflow evidence cannot be used as a field value', [
          { path: 'data', code: 'NOT_ALLOWED', params: { fileId: id, reason: 'EVIDENCE' } },
        ]);
      const f = by.get(id);
      if (!f) {
        // unknown here (or another organization's, invisible under RLS): online it was never uploaded
        if (!offline)
          throw new AppError('FORBIDDEN', 'This file belongs to someone else', {
            reason: 'FILE_NOT_OWNED',
            fileId: id,
          });
        continue;
      }
      if (f.parentType === 'entity_record' && f.parentId === recordId) continue;
      if (f.ownerUserId !== auth.userId)
        throw new AppError('FORBIDDEN', 'This file belongs to someone else', { reason: 'FILE_NOT_OWNED', fileId: id });
      const purpose = await this.files.purpose(f.purpose);
      if (!purpose?.parentTypes.includes('entity_record'))
        throw invalid('This file cannot be attached here', [
          { path: 'data', code: 'NOT_ALLOWED', params: { fileId: id, purpose: f.purpose } },
        ]);
      if (!offline && (f.status !== 'READY' || f.deletedAt))
        throw new AppError('CONFLICT', 'This file cannot be used', {
          reason: 'FILE_NOT_USABLE',
          fileId: id,
          status: f.status,
        });
    }
    await this.files.reference(tx, auth.tenantId, auth.userId, ids, 'FORM_FILE', {
      type: 'entity_record',
      id: recordId,
    });
  }

  /** Workflow engine registers itself (avoids a module cycle). */
  setWorkflowHook(hook: RecordWorkflowHook): void {
    this.workflow = hook;
  }

  // ───────────────────────────── authorization ─────────────────────────────

  /** 403 FORBIDDEN / CHANNEL_NOT_ALLOWED for entity.<key>.<action>. */
  async need(auth: AuthContext, authz: Authz, key: string, action: EntityAction): Promise<string> {
    const perm = entityPermissionKey(key, action);
    if (!authz.permissions.has(perm)) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: perm });
    }
    const channel = RequestContext.get()?.channel ?? 'WEB';
    const e = (await this.catalogue.load(auth.tenantId, authz.authzVersion)).byKey.get(perm);
    if (!e || !permissionAllowsChannel(e.channel, channel)) {
      throw new AppError('CHANNEL_NOT_ALLOWED', 'This function is not available on this channel', {
        permission: perm,
        channel,
      });
    }
    return perm;
  }

  async can(auth: AuthContext, authz: Authz, key: string, action: EntityAction): Promise<boolean> {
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
    if (seesAll(v)) return Prisma.sql`TRUE`;
    const [owner, node] = [Prisma.raw(`${alias}.owner_user_id`), Prisma.raw(`${alias}.node_id`)];
    const tree = def.nodeTreeKey;
    if (!tree) return this.scope.sql(v, owner);
    return this.scope.perGrant(
      v,
      (one) => Prisma.sql`(${this.scope.sql(one, owner)}
        OR (${node} IS NOT NULL AND ${this.scope.nodeSql(one, tree, node)}))`,
    );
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
    authz: Authz,
    key: string,
    id: string,
    lock = false,
  ): Promise<EntityRecord> {
    const perm = await this.need(auth, authz, key, 'view');
    const p = await this.published(tx, key);
    return this.loadVisible(tx, p, this.scope.visible(auth, perm), id, lock);
  }

  /**
   * Is the record inside the scope of EVERY permission in `perms` (H3/H4: scope is per permission — the view scope
   * never widens what another permission covers)? The caller checked it holds them.
   */
  async inScopeOf(tx: Tx, auth: AuthContext, key: string, id: string, perms: readonly string[]): Promise<boolean> {
    const p = await this.published(tx, key);
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM entity_records r
       WHERE r.id = ${id}::uuid AND r.entity_key = ${key} AND r.deleted_at IS NULL
         AND ${this.visibleSql(this.scope.visible(auth, perms, 'all'), p.def)}`;
    return rows.length > 0;
  }

  /**
   * Lookup / relation targets the caller may see (M1/M12, §11.8), as a subset of `ids` (live rows of the tenant):
   * entity records need entity.<target>.view + its scope; customers need customer.record.view or the mobile customers
   * gate + scope on the assigned user; users need employee.record.view + scope (else only the caller).
   */
  async visibleTargets(tx: Tx, auth: AuthContext, authz: Authz, target: string, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const list = Prisma.sql`ANY(${ids}::uuid[])`;
    if (target === 'customer') {
      const keys = [PERM.customerView, ...(await this.gates.anyOf(GATE.customers))].filter((k) =>
        authz.permissions.has(k),
      );
      if (!keys.length) return new Set();
      const v = this.scope.visible(auth, keys, 'any');
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT c.id FROM customers c WHERE c.id = ${list} AND c.deleted_at IS NULL
           AND ${this.scope.customerSql(v, 'c')}`;
      return new Set(rows.map((r) => r.id));
    }
    if (target === 'user') {
      if (!authz.permissions.has(PERM.employeeView)) return new Set(ids.filter((i) => i === auth.userId));
      const v = this.scope.visible(auth, PERM.employeeView);
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT u.id FROM users u WHERE u.id = ${list} AND ${this.scope.sql(v, Prisma.raw('u.id'))}`;
      return new Set(rows.map((r) => r.id));
    }
    if (target === 'visit') {
      // Simulator run 2 C1: a visit purpose form's submission is readable by whoever sees the visit (visit.record.view
      // + scope on the visit's owner), and by the owner
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT x.id FROM visits x WHERE x.id = ${list} AND ${this.visitSeenSql(auth, authz, 'x')}`;
      return new Set(rows.map((r) => r.id));
    }
    if (!(await this.can(auth, authz, target, 'view'))) return new Set();
    let p: Published;
    try {
      p = await this.published(tx, target);
    } catch {
      return new Set();
    }
    const v = this.scope.visible(auth, entityPermissionKey(target, 'view'));
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM entity_records r WHERE r.id = ${list} AND r.entity_key = ${target} AND r.deleted_at IS NULL
         AND ${this.visibleSql(v, p.def)}`;
    return new Set(rows.map((r) => r.id));
  }

  /**
   * SQL "`column` is a live record of `key` the caller sees" (entity.<key>.view + scope), or null when the caller cannot
   * see any record of it.
   */
  async visibleRecordSql(
    tx: Tx,
    auth: AuthContext,
    authz: Authz,
    key: string,
    column: Prisma.Sql,
  ): Promise<Prisma.Sql | null> {
    // Simulator part 2 N2: the list of a visit form's submissions follows the same rule as one submission
    if (key === 'visit')
      return Prisma.sql`${column} IN (SELECT x.id FROM visits x WHERE ${this.visitSeenSql(auth, authz, 'x')})`;
    if (!(await this.can(auth, authz, key, 'view'))) return null;
    let p: Published;
    try {
      p = await this.published(tx, key);
    } catch {
      return null;
    }
    const v = this.scope.visible(auth, entityPermissionKey(key, 'view'));
    return Prisma.sql`${column} IN (SELECT r.id FROM entity_records r
      WHERE r.entity_key = ${key} AND r.deleted_at IS NULL AND ${this.visibleSql(v, p.def)})`;
  }

  /** A visit the caller sees: its owner, or visit.record.view in scope of the owner (one rule for list and detail). */
  private visitSeenSql(auth: AuthContext, authz: Authz, alias: string): Prisma.Sql {
    const x = Prisma.raw(alias);
    const v = authz.permissions.has(PERM.visitView) ? this.scope.visible(auth, PERM.visitView) : null;
    return Prisma.sql`(${x}.deleted_at IS NULL AND (${x}.user_id = ${auth.userId}::uuid
      OR ${v ? this.scope.sql(v, Prisma.sql`${x}.user_id`) : Prisma.sql`FALSE`}))`;
  }

  /** Lookup check of the form runtime bound to the caller. */
  lookupsFor(auth: AuthContext, authz: Authz): LookupVisibility {
    return (tx, target, ids) => this.visibleTargets(tx, auth, authz, target, ids);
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
      lockedFields: r.lockedFields,
      location:
        r.lat != null && r.lng != null
          ? {
              lat: r.lat,
              lng: r.lng,
              accuracyM: r.locationAccuracyM,
              capturedAt: r.locationCapturedAt?.toISOString() ?? null,
            }
          : null,
      version: r.version,
      createdBy: r.createdBy,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  // ───────────────────────────── reads ─────────────────────────────

  async list(
    auth: AuthContext,
    authz: Authz,
    key: string,
    q: RecordFilterQuery & { cursor?: string; limit: number },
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
      conds.push(...this.listConds(p, q, filters));
      // Phase 10 (§7.2): an explicit sort (anything but the default updatedAt desc) pages on (sort value, id)
      const sorted = q.sort !== undefined || q.order !== undefined ? sortSpec(p.def, q.sort, q.order) : null;
      if (sorted && !(sorted.key === 'updatedAt' && sorted.order === 'desc')) {
        if (q.cursor) conds.push(sortAfter(sorted, decodeSortCursor(q.cursor, sorted)));
        const dir = Prisma.raw(sorted.order === 'asc' ? 'ASC' : 'DESC');
        const ids = await tx.$queryRaw<{ id: string; n: boolean; v: string | null }[]>`
          SELECT r.id, (${sorted.expr} IS NULL) AS n, (${sorted.expr})::text AS v
            FROM entity_records r WHERE ${Prisma.join(conds, ' AND ')}
           ORDER BY (${sorted.expr} IS NULL) ASC, ${sorted.expr} ${dir}, r.id ${dir} LIMIT ${q.limit + 1}`;
        const page = ids.slice(0, q.limit);
        const rows = page.length
          ? await tx.entityRecord.findMany({ where: { id: { in: page.map((r) => r.id) } } })
          : [];
        const byId = new Map(rows.map((r) => [r.id, r]));
        const items = page.map((r) => byId.get(r.id)!).filter(Boolean);
        const last = page.at(-1);
        const hasMore = ids.length > q.limit;
        return {
          items: await this.withSla(tx, items),
          nextCursor: hasMore && last ? encodeSortCursor(sorted, last.n, last.v, last.id) : null,
          hasMore,
        };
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
        items: await this.withSla(tx, items),
        nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
        hasMore,
      };
    });
  }

  /**
   * The list's filters (state, owner, node, ids, near me, full-text search, f.<searchField>) as SQL over `r`, validated
   * the same way for the list and the CSV export (400 NOT_FILTERABLE / TYPE). Scope is added by the caller.
   */
  private listConds(p: Published, q: RecordFilterQuery, filters: Record<string, string>): Prisma.Sql[] {
    const out: Prisma.Sql[] = [];
    if (q.state) out.push(Prisma.sql`r.state_key = ${q.state}`);
    if (q.ownerUserId) out.push(Prisma.sql`r.owner_user_id = ${q.ownerUserId}::uuid`);
    if (q.nodeId) out.push(Prisma.sql`r.node_id = ${q.nodeId}::uuid`);
    if (q.ids) out.push(Prisma.sql`r.id = ANY(${q.ids}::uuid[])`);
    if (q.nearLat !== undefined && q.nearLng !== undefined) {
      const radius = q.radiusM ?? 1000;
      const dLat = (radius / 6_371_000) * (180 / Math.PI);
      const dLng = dLat / Math.max(Math.cos((q.nearLat * Math.PI) / 180), 0.01);
      out.push(Prisma.sql`r.lat BETWEEN ${q.nearLat - dLat} AND ${q.nearLat + dLat}
        AND r.lng BETWEEN ${q.nearLng - dLng} AND ${q.nearLng + dLng}
        AND 2 * 6371000 * asin(sqrt(power(sin(radians(r.lat - ${q.nearLat}) / 2), 2)
            + cos(radians(${q.nearLat})) * cos(radians(r.lat)) * power(sin(radians(r.lng - ${q.nearLng}) / 2), 2))) <= ${radius}`);
    }
    if (q.search) out.push(Prisma.sql`r.search_text @@ plainto_tsquery('simple', ${q.search})`);
    const searchable = new Set(p.def.searchFields);
    const idx = fieldIndex(p.def.schema);
    for (const [f, val] of Object.entries(filters)) {
      if (!searchable.has(f)) {
        throw invalid('Filter on a field that is not a search field', [{ path: `f.${f}`, code: 'NOT_FILTERABLE' }]);
      }
      // Containment (@>) with the typed value: served by the jsonb_path_ops GIN index (L9 / M14).
      const typed = filterValue(idx.get(f)?.type, val);
      if (typed === undefined) throw invalid('Invalid filter value', [{ path: `f.${f}`, code: 'TYPE' }]);
      out.push(Prisma.sql`r.data @> ${JSON.stringify({ [f]: typed })}::jsonb`);
    }
    return out;
  }

  async get(auth: AuthContext, authz: Authz, key: string, id: string) {
    const perm = await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      return (await this.withSla(tx, [await this.loadVisible(tx, p, this.scope.visible(auth, perm), id)]))[0]!;
    });
  }

  /** Views + the earliest running SLA timer per record (sla_timers, §9). */
  private async withSla(tx: Tx, rows: EntityRecord[]) {
    const timers = rows.length
      ? await tx.slaTimer.findMany({
          where: { recordId: { in: rows.map((r) => r.id) }, stoppedAt: null },
          orderBy: { dueAt: 'asc' },
          select: { recordId: true, dueAt: true },
        })
      : [];
    const now = Date.now();
    return rows.map((r) => {
      const t = timers.find((x) => x.recordId === r.id);
      return { ...this.view(r), sla: t ? { dueAt: t.dueAt.toISOString(), overdue: t.dueAt.getTime() <= now } : null };
    });
  }

  // ───────────────────────────── writes ─────────────────────────────

  private async checkNode(tx: Tx, p: Published, v: Visible, nodeId: string | null | undefined) {
    if (nodeId === undefined || nodeId === null) return;
    if (!p.def.nodeTreeKey) {
      throw invalid('This entity is not linked to a hierarchy', [{ path: 'nodeId', code: 'NOT_ALLOWED' }]);
    }
    const n = await tx.hierarchyNode.findFirst({ where: { id: nodeId, treeKey: p.def.nodeTreeKey, deletedAt: null } });
    if (!n) throw invalid('Unknown node', [{ path: 'nodeId', code: 'NOT_FOUND' }]);
    await this.scope.assertNodeVisible(tx, v, p.def.nodeTreeKey, nodeId);
  }

  /**
   * Owner of a new record (`current` undefined) or a changed owner (`current` = stored owner). CREATOR mode: the owner
   * is always the creator — a create may name the caller, an update may not change it at all (L13). ASSIGNED: an
   * ACTIVE user in the caller's scope. Errors on `ownerUserId` (NOT_ALLOWED / NOT_FOUND, never a 404).
   */
  private async checkOwner(
    tx: Tx,
    p: Published,
    v: Visible,
    auth: AuthContext,
    ownerUserId: string | null | undefined,
    current?: string | null,
  ) {
    if (ownerUserId === undefined || ownerUserId === null) return;
    if (current === undefined && ownerUserId === auth.userId) return;
    if (p.def.ownerMode !== 'ASSIGNED') {
      throw invalid('The owner is the creator for this entity', [{ path: 'ownerUserId', code: 'NOT_ALLOWED' }]);
    }
    const u = await tx.user.findFirst({ where: { id: ownerUserId, status: 'ACTIVE' }, select: { id: true } });
    if (!u || !(await this.scope.isVisible(tx, v, ownerUserId))) {
      throw invalid('Unknown owner', [{ path: 'ownerUserId', code: 'NOT_FOUND' }]);
    }
  }

  /**
   * Edit policy (H2, §11.8): a record whose state is in a locked category (definition editPolicy, default DONE +
   * CANCELLED) cannot be edited — 409 CONFLICT reason RECORD_LOCKED.
   */
  private async assertEditable(tx: Tx, p: Published, r: EntityRecord) {
    if (!r.workflowKey || !r.workflowVersion || !this.workflow) return;
    const category = await this.workflow.stateCategory(tx, r.workflowKey, r.workflowVersion, r.stateKey);
    if (category && lockedCategoriesOf(p.def).includes(category)) {
      throw new AppError('CONFLICT', 'This record can no longer be edited in its current state', {
        reason: 'RECORD_LOCKED',
        state: r.stateKey,
        category,
      });
    }
  }

  private assertNotPending(r: EntityRecord) {
    if (r.pendingApprovalRequestId) {
      throw new AppError('CONFLICT', 'The record is waiting for an approval', {
        reason: 'PENDING_APPROVAL',
        approvalRequestId: r.pendingApprovalRequestId,
      });
    }
  }

  /**
   * Next auto-number (§11.9): the counter row of (organization, entity, period) is created if missing, then locked
   * FOR UPDATE and advanced in the caller's transaction — parallel creates queue on the row, a rolled-back create
   * gives its number back. A number already held by a live record (definition changed, data imported earlier) is
   * skipped, so two records never share one.
   */
  private async nextNumber(tx: Tx, tenantId: string, p: Published): Promise<string> {
    const a = p.def.autoNumber!;
    const day = await tenantToday(tx, tenantId);
    const period = periodKey(a.reset, day);
    await tx.$executeRaw`
      INSERT INTO entity_number_counters (id, tenant_id, entity_key, period_key, last_value, updated_at)
      VALUES (gen_random_uuid(), ${tenantId}::uuid, ${p.key}, ${period}, 0, now())
      ON CONFLICT (tenant_id, entity_key, period_key) DO NOTHING`;
    const [row] = await tx.$queryRaw<{ id: string; last_value: bigint }[]>`
      SELECT id, last_value FROM entity_number_counters
       WHERE tenant_id = ${tenantId}::uuid AND entity_key = ${p.key} AND period_key = ${period}
       FOR UPDATE`;
    let seq = BigInt(row!.last_value);
    let value = '';
    for (let tries = 0; tries < 1000; tries++) {
      seq += 1n;
      value = formatNumber(a, day, seq);
      const [taken] = await tx.$queryRaw<{ n: number }[]>`
        SELECT 1 AS n FROM entity_records
         WHERE entity_key = ${p.key} AND deleted_at IS NULL
           AND data @> ${JSON.stringify({ [a.field]: value })}::jsonb
         LIMIT 1`;
      if (!taken) break;
    }
    await tx.$executeRaw`UPDATE entity_number_counters SET last_value = ${seq}, updated_at = now()
      WHERE id = ${row!.id}::uuid`;
    return value;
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

  /**
   * Create inside an open tenant transaction (records API, import, forms). Read-only fields must keep their defaults
   * (READ_ONLY, H2); lookups must point at targets the caller sees (M1). `prepared` = values already cleaned and
   * validated by the caller (CSV import, M16).
   */
  async createIn(
    tx: Tx,
    auth: AuthContext,
    authz: Authz,
    p: Published,
    v: Visible,
    input: In<typeof RecordCreateRequest>,
    opts: { audit?: boolean; prepared?: Record<string, unknown>; id?: string; offline?: boolean } = {},
  ) {
    await this.checkNode(tx, p, v, input.nodeId);
    await this.checkOwner(tx, p, v, auth, input.ownerUserId);
    const wf = p.def.workflowKey && this.workflow ? await this.workflow.initialState(tx, p.def.workflowKey) : null;
    const prepared =
      opts.prepared ??
      (await this.runtime.prepare(tx, auth.tenantId, p.def.schema, input.data, {
        data: exprContext({ userId: auth.userId, state: wf?.state ?? null, entityKey: p.key }),
        lookups: this.lookupsFor(auth, authz),
        readOnly: { changes: input.data, locked: autoLocked(p.def) },
      }));
    // §11.9: the server numbers the record (after validation; the counter row is locked until commit).
    const data = p.def.autoNumber
      ? { ...prepared, [p.def.autoNumber.field]: await this.nextNumber(tx, auth.tenantId, p) }
      : prepared;
    const title = recordTitle(p.def, data);
    const r = await tx.entityRecord.create({
      data: {
        // Phase 10: the phone names its record (sync entity_record CREATE: entityId)
        id: opts.id ?? randomUUID(),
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
        ...recordLocation(p.def, data),
        createdBy: auth.userId,
        updatedBy: auth.userId,
      },
    });
    await this.writeUnique(tx, auth.tenantId, p, r.id, data);
    await this.index(tx, p, r.id, title, data);
    const named = fileIdsInValues(p.def.schema.fields, data);
    await this.linkFiles(tx, auth, r.id, named, !!opts.offline);
    await this.keepFileRefs(tx, auth.tenantId, r.id, named);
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

  async create(auth: AuthContext, authz: Authz, key: string, input: In<typeof RecordCreateRequest>) {
    const perm = await this.need(auth, authz, key, 'create');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      return this.view(await this.createIn(tx, auth, authz, p, this.scope.visible(auth, perm), input));
    });
  }

  async update(auth: AuthContext, authz: Authz, key: string, id: string, input: In<typeof RecordUpdateRequest>) {
    const perm = await this.need(auth, authz, key, 'update');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      return this.view(await this.updateIn(tx, auth, authz, p, this.scope.visible(auth, perm), id, input));
    });
  }

  /**
   * Update inside an open tenant transaction (records API, phone sync entity_record UPDATE — Phase 10). The record must
   * be visible for `v` (404), at `input.version` (409 VERSION_CONFLICT), not waiting for an approval and editable.
   */
  async updateIn(
    tx: Tx,
    auth: AuthContext,
    authz: Authz,
    p: Published,
    v: Visible,
    id: string,
    input: In<typeof RecordUpdateRequest>,
    opts: { offline?: boolean } = {},
  ): Promise<EntityRecord> {
    const key = p.key;
    {
      const cur = await this.loadVisible(tx, p, v, id, true);
      if (cur.version !== input.version) throw conflict(cur.version);
      this.assertNotPending(cur);
      await this.assertEditable(tx, p, cur);
      if (input.nodeId !== undefined) await this.checkNode(tx, p, v, input.nodeId);
      if (input.ownerUserId !== undefined && input.ownerUserId !== cur.ownerUserId) {
        await this.checkOwner(tx, p, v, auth, input.ownerUserId, cur.ownerUserId);
      }
      const before = (cur.data && typeof cur.data === 'object' ? cur.data : {}) as Record<string, unknown>;
      const merged: Record<string, unknown> = { ...before };
      for (const [k, val] of Object.entries(input.data ?? {})) {
        if (val === null) delete merged[k];
        else merged[k] = val;
      }
      // Fields an approval / transition relied on (locked_fields) and read-only fields keep their stored values.
      // A locked calculated field locks its inputs too (M.2 #24), and the cleaned result is re-checked so no path
      // (defaults, migrations of the definition) can move a locked value.
      const locked = new Map(lockClosure(p.def.schema, cur.lockedFields).map((k) => [k, 'APPROVED']));
      if (p.def.autoNumber && !locked.has('*')) locked.set(p.def.autoNumber.field, AUTO_NUMBER_REASON);
      const data = await this.runtime.prepare(tx, auth.tenantId, p.def.schema, merged, {
        data: exprContext({ userId: auth.userId, state: cur.stateKey, entityKey: key, recordId: cur.id }),
        lookups: this.lookupsFor(auth, authz),
        readOnly: { changes: input.data ?? {}, stored: before, locked },
        previous: before,
      });
      const moved = cur.lockedFields
        .filter((k) => k !== '*')
        .filter((k) => JSON.stringify(data[k] ?? null) !== JSON.stringify(before[k] ?? null));
      if (moved.length) {
        throw invalid(
          'Some values cannot be changed',
          moved.map((k) => ({ path: k, code: 'READ_ONLY', params: { reason: 'APPROVED' } })),
        );
      }
      const title = recordTitle(p.def, data);
      const saved = await tx.entityRecord.update({
        where: { id },
        data: {
          data: data as Prisma.InputJsonValue,
          title,
          ...recordLocation(p.def, data),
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
      // files: newly named ones are linked; ones no longer in the values are detached (as expense receipts) — the
      // audit keeps the old values, the orphan clean-up removes the file after files.orphanDays
      const was = new Set(fileIdsInValues(p.def.schema.fields, before));
      const now = fileIdsInValues(p.def.schema.fields, data);
      const evidence = await this.evidenceIds(tx, id);
      const gone = [...was].filter((f) => !now.includes(f) && !evidence.has(f));
      if (gone.length)
        await tx.fileMetadata.updateMany({
          where: { id: { in: gone }, parentType: 'entity_record', parentId: id },
          data: { parentType: null, parentId: null, detachedAt: new Date() },
        });
      await this.keepFileRefs(tx, auth.tenantId, id, now);
      await this.linkFiles(
        tx,
        auth,
        id,
        now.filter((f) => !was.has(f)),
        !!opts.offline,
      );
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
      return saved;
    }
  }

  async remove(auth: AuthContext, authz: Authz, key: string, id: string, input: In<typeof RecordDeleteRequest>) {
    const perm = await this.need(auth, authz, key, 'delete');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      const cur = await this.loadVisible(tx, p, this.scope.visible(auth, perm), id, true);
      if (cur.version !== input.version) throw conflict(cur.version);
      this.assertNotPending(cur);
      const now = new Date();
      await tx.entityRecord.update({
        where: { id },
        data: { deletedAt: now, updatedAt: now, version: { increment: 1 } },
      });
      await tx.entityRecordUniqueKey.deleteMany({ where: { recordId: id } });
      // review L7: the deleted record's files leave it (the orphan clean-up removes them after files.orphanDays)
      await tx.fileMetadata.updateMany({
        where: { parentType: 'entity_record', parentId: id },
        data: { parentType: null, parentId: null, detachedAt: now },
      });
      await tx.entityRecordFile.deleteMany({ where: { recordId: id } });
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

  async relations(auth: AuthContext, authz: Authz, key: string, id: string) {
    const perm = await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      await this.loadVisible(tx, p, this.scope.visible(auth, perm), id);
      const rows = await tx.entityRelation.findMany({
        where: { fromRecordId: id, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      const out = [];
      for (const r of rows) {
        out.push({
          id: r.id,
          relationKey: r.relationKey,
          target: r.target,
          fromRecordId: r.fromRecordId,
          toId: r.toId,
          toTitle: await this.titleOf(tx, auth, authz, r.target, r.toId),
          createdAt: r.createdAt.toISOString(),
        });
      }
      return out;
    });
  }

  /** Title of a relation target the caller may see; null when it is gone or outside their permission / scope (M12). */
  private async titleOf(tx: Tx, auth: AuthContext, authz: Authz, target: string, id: string): Promise<string | null> {
    if (!(await this.visibleTargets(tx, auth, authz, target, [id])).has(id)) return null;
    if (target === 'customer')
      return (await tx.customer.findFirst({ where: { id, deletedAt: null }, select: { name: true } }))?.name ?? null;
    if (target === 'user') return (await tx.user.findFirst({ where: { id }, select: { name: true } }))?.name ?? null;
    return (
      (await tx.entityRecord.findFirst({ where: { id, entityKey: target, deletedAt: null }, select: { title: true } }))
        ?.title ?? null
    );
  }

  async addRelation(auth: AuthContext, authz: Authz, key: string, id: string, input: In<typeof RelationCreateRequest>) {
    const perm = await this.need(auth, authz, key, 'update');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      const cur = await this.loadVisible(tx, p, this.scope.visible(auth, perm), id, true);
      this.assertNotPending(cur);
      await this.assertEditable(tx, p, cur);
      const def = p.def.relations.find((r) => r.key === input.relationKey);
      if (!def) throw invalid('Unknown relation', [{ path: 'relationKey', code: 'NOT_FOUND' }]);
      // Missing and invisible targets answer the same (no existence oracle, M1).
      if ((await this.titleOf(tx, auth, authz, def.target, input.toId)) === null) {
        throw invalid('Unknown target', [{ path: 'toId', code: 'NOT_FOUND' }]);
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
        toTitle: await this.titleOf(tx, auth, authz, def.target, r.toId),
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async removeRelation(auth: AuthContext, authz: Authz, key: string, id: string, relId: string) {
    const perm = await this.need(auth, authz, key, 'update');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await this.published(tx, key);
      const cur = await this.loadVisible(tx, p, this.scope.visible(auth, perm), id, true);
      this.assertNotPending(cur);
      await this.assertEditable(tx, p, cur);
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

  /**
   * CSV export: records inside the scope of BOTH entity.<key>.view and entity.<key>.export (H3, intersection — one
   * permission's wide scope never widens the other). One raw query streams the columns (no id IN list, M24).
   */
  async exportCsv(
    auth: AuthContext,
    authz: Authz,
    key: string,
    q: RecordFilterQuery = {},
    filters: Record<string, string> = {},
  ) {
    const exp = await this.need(auth, authz, key, 'export');
    const view = await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const p = await this.published(tx, key);
        // Phase 10 (web ask, §11.8): the list's search / state / filters / sort, validated and applied the same way
        const sorted = q.sort !== undefined || q.order !== undefined ? sortSpec(p.def, q.sort, q.order) : null;
        const vis = Prisma.join(
          [this.visibleSql(this.scope.visible(auth, [view, exp], 'all'), p.def), ...this.listConds(p, q, filters)],
          ' AND ',
        );
        const dir = Prisma.raw(sorted?.order === 'asc' ? 'ASC' : 'DESC');
        // no sort asked: creation order (unchanged); a sort: exactly the list's order (empty values last, then id)
        const orderBy = sorted
          ? Prisma.sql`(${sorted.expr} IS NULL) ASC, ${sorted.expr} ${dir}, r.id ${dir}`
          : Prisma.sql`r.created_at, r.id`;
        const [cnt] = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM entity_records r WHERE r.entity_key = ${key} AND r.deleted_at IS NULL AND ${vis}`;
        assertExportSize(Number(cnt?.n ?? 0), this.config.EXPORT_MAX_ROWS);
        const rows = await tx.$queryRaw<
          {
            id: string;
            title: string;
            state_key: string | null;
            node_id: string | null;
            owner_user_id: string | null;
            data: unknown;
            updated_at: Date;
          }[]
        >`
          SELECT r.id, r.title, r.state_key, r.node_id, r.owner_user_id, r.data, r.updated_at
            FROM entity_records r WHERE r.entity_key = ${key} AND r.deleted_at IS NULL AND ${vis}
           ORDER BY ${orderBy}`;
        const fields = [...fieldIndex(p.def.schema).values()].filter((f) => f.type !== 'section');
        const headers = ['id', 'title', 'state', 'node_id', 'owner_user_id', ...fields.map((f) => f.key), 'updated_at'];
        const body = toCsv(
          headers,
          rows.map((r) => {
            const d = (r.data ?? {}) as Record<string, unknown>;
            return [
              r.id,
              r.title,
              r.state_key,
              r.node_id,
              r.owner_user_id,
              ...fields.map((f) => toCsvCell(d[f.key])),
              r.updated_at.toISOString(),
            ];
          }),
        );
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'entity_record.exported',
          entity: `entity_record:${key}`,
          metadata: {
            rows: rows.length,
            ...(q.search || q.state || Object.keys(filters).length || sorted
              ? { query: { search: q.search ?? null, state: q.state ?? null, filters, sort: sorted?.key ?? null } }
              : {}),
          },
        });
        // named after the organization's day (not the UTC date)
        return { filename: `${key}-${await tenantToday(tx, auth.tenantId)}.csv`, body };
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * CSV import as a data job: every row is validated first (engine + AJV + lookups + unique, also within the file);
   * with dryRun or any error nothing is written and the job keeps the error report. Synchronous for ≤ 2000 rows.
   */
  async importCsv(auth: AuthContext, authz: Authz, key: string, input: In<typeof RecordImportRequest>) {
    const perm = await this.need(auth, authz, key, 'import');
    let table;
    try {
      table = parseCsv(input.csv, { maxRows: MAX_IMPORT_ROWS, maxCells: 320, lowercaseHeader: false });
    } catch (e) {
      if (e instanceof CsvError) throw invalid(e.message, [{ path: 'csv', code: e.code }]);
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
            throw invalid(
              'Unknown columns',
              unknown.map((column) => ({ path: `header.${column}`, code: 'UNKNOWN_COLUMN', params: { column } })),
            );
          }
          const rows = csvObjects(table);
          // One engine context for the whole file (masters, today, RE2 patterns) — M16.
          const wf =
            p.def.workflowKey && this.workflow ? await this.workflow.initialState(tx, p.def.workflowKey) : null;
          const engine: EngineContext = await this.runtime.context(tx, auth.tenantId, p.def.schema, {
            data: exprContext({ userId: auth.userId, state: wf?.state ?? null, entityKey: key }),
          });
          const lookups = this.lookupsFor(auth, authz);
          const seen = new Map<string, number>();
          const wantUnique: { row: number; field: string; norm: string }[] = [];
          const prepared: { row: number; input: In<typeof RecordCreateRequest>; data: Record<string, unknown> }[] = [];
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
            const before = errors.length;
            await this.rowErrors(row, 'node_id', errors, () => this.checkNode(tx, p, v, one.nodeId));
            await this.rowErrors(row, 'owner_user_id', errors, () => this.checkOwner(tx, p, v, auth, one.ownerUserId));
            let cleaned: Record<string, unknown> | null = null;
            await this.rowErrors(row, '', errors, async () => {
              cleaned = await this.runtime.prepare(tx, auth.tenantId, p.def.schema, data, {
                engine,
                lookups,
                readOnly: { changes: data, locked: autoLocked(p.def) },
              });
            });
            if (!cleaned) continue;
            for (const u of uniqueValues(p.def, cleaned)) {
              const k = `${u.field}\u0000${u.norm}`;
              if (seen.has(k)) errors.push({ row, path: u.field, code: 'UNIQUE' });
              seen.set(k, row);
              wantUnique.push({ row, ...u });
            }
            if (errors.length === before) prepared.push({ row, input: one, data: cleaned });
          }
          // Values already taken by stored records: one query for the whole file.
          if (wantUnique.length) {
            const taken = await tx.entityRecordUniqueKey.findMany({
              where: { entityKey: key, OR: wantUnique.map((u) => ({ fieldKey: u.field, valueNorm: u.norm })) },
              select: { fieldKey: true, valueNorm: true },
            });
            const t = new Set(taken.map((x) => `${x.fieldKey}\u0000${x.valueNorm}`));
            for (const u of wantUnique)
              if (t.has(`${u.field}\u0000${u.norm}`)) errors.push({ row: u.row, path: u.field, code: 'UNIQUE' });
          }
          errors.sort((a, b) => a.row - b.row);
          if (input.dryRun || errors.length) {
            created = errors.length ? 0 : prepared.length;
            return;
          }
          for (const x of prepared) {
            await this.createIn(tx, auth, authz, p, v, x.input, { audit: false, prepared: x.data });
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

  /** Runs one row check; VALIDATION_FAILED details / NOT_FOUND become row errors (NOT_FOUND under `fallback`, L8). */
  private async rowErrors(
    row: number,
    fallback: string,
    errors: { row: number; path: string; code: string }[],
    fn: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await fn();
    } catch (e) {
      if (e instanceof AppError && e.code === 'VALIDATION_FAILED') {
        const d = e.details as (FieldError | { path: string; code?: string })[] | undefined;
        for (const x of Array.isArray(d) ? d : [{ path: fallback, code: 'INVALID' }]) {
          const path = x.path === 'nodeId' ? 'node_id' : x.path === 'ownerUserId' ? 'owner_user_id' : x.path;
          errors.push({ row, path, code: x.code ?? 'INVALID' });
        }
      } else if (e instanceof AppError && e.code === 'NOT_FOUND') {
        errors.push({ row, path: fallback, code: 'NOT_FOUND' });
      } else throw e;
    }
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

  /** A data job: its creator, or an import holder whose import scope covers the creator (L8); others 404. */
  async job(auth: AuthContext, authz: Authz, key: string, id: string) {
    const perm = await this.need(auth, authz, key, 'import');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const j = await tx.dataJob.findFirst({ where: { id, entityKey: key } });
      const mine = !!j && j.createdBy === auth.userId;
      if (
        !j ||
        (!mine && (!j.createdBy || !(await this.scope.isVisible(tx, this.scope.visible(auth, perm), j.createdBy))))
      ) {
        throw new AppError('NOT_FOUND', 'Job not found');
      }
      return this.jobView(j);
    });
  }

  // ───────────────────────────── client definitions ─────────────────────────────

  async publishedList(auth: AuthContext, authz: Authz) {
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

  async publishedOne(auth: AuthContext, authz: Authz, key: string) {
    await this.need(auth, authz, key, 'view');
    return this.prisma.withTenant(auth.tenantId, (tx) => this.publishedView(tx, auth, authz, key));
  }

  private async publishedView(tx: Tx, auth: AuthContext, authz: Authz, key: string) {
    const p = await this.published(tx, key);
    const actions = ['view', 'create', 'update', 'delete', 'export', 'import'] as const;
    const can = Object.fromEntries(
      await Promise.all(actions.map(async (a) => [a, await this.can(auth, authz, key, a)] as const)),
    ) as Record<(typeof actions)[number], boolean>;
    const wfKey = p.def.workflowKey;
    const workflow = wfKey
      ? publishedWorkflowView(
          wfKey,
          await tx.workflowDefinition.findMany({
            where: { key: wfKey },
            select: { version: true, isPublished: true, definition: true },
            orderBy: { version: 'desc' },
            take: 50,
          }),
        )
      : null;
    return {
      key,
      labels: (p.labels ?? {}) as Record<string, string>,
      pluralLabels: (p.pluralLabels ?? {}) as Record<string, string>,
      icon: p.icon,
      version: p.version,
      definition: p.def,
      can,
      workflow,
    };
  }
}

/** f.<field>=<text> → the typed JSON value stored for that field type (undefined = not a valid value). */
function filterValue(type: string | undefined, raw: string): unknown {
  switch (type) {
    case 'number':
    case 'decimal':
    case 'currency':
    case 'rating': {
      const n = Number(raw);
      return raw.trim() !== '' && Number.isFinite(n) ? n : undefined;
    }
    case 'checkbox':
      return raw === 'true' ? true : raw === 'false' ? false : undefined;
    default:
      return raw;
  }
}

/**
 * Location columns of a record (Phase 7): the value of the definition's `locationField` (default: the first geo field
 * of the schema) — `{ lat, lng, accuracy?, capturedAt? }` — or nulls.
 */
export function recordLocation(
  def: { schema: { fields: unknown[] }; locationField?: string | null },
  data: Record<string, unknown>,
): { lat: number | null; lng: number | null; locationAccuracyM: number | null; locationCapturedAt: Date | null } {
  const none = { lat: null, lng: null, locationAccuracyM: null, locationCapturedAt: null };
  const fields = (def.schema.fields ?? []) as { key?: unknown; type?: unknown }[];
  const key =
    def.locationField ??
    (fields.find((f) => f && f.type === 'geo' && typeof f.key === 'string')?.key as string | undefined);
  if (!key) return none;
  const v = data[key] as { lat?: unknown; lng?: unknown; accuracy?: unknown; capturedAt?: unknown } | null | undefined;
  if (!v || typeof v !== 'object' || typeof v.lat !== 'number' || typeof v.lng !== 'number') return none;
  const at = typeof v.capturedAt === 'string' ? new Date(v.capturedAt) : null;
  return {
    lat: v.lat,
    lng: v.lng,
    locationAccuracyM: typeof v.accuracy === 'number' ? v.accuracy : null,
    locationCapturedAt: at && !Number.isNaN(at.getTime()) ? at : null,
  };
}
