import { Inject, Injectable, Optional } from '@nestjs/common';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import { Prisma, type CustomerContact } from '../generated/prisma/client.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { MasterValueRecord, TerminologyRecord } from '../contracts/records.js';
import type { PullChange, PullDataset, SyncPullResponse } from '../contracts/sync.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { type CursorCheck, type CursorPosition, decodeCursor, encodeCursor } from './cursor.js';
import { limitRecord, PositionAccess, reloadDue } from '../rbac/position-access.js';
import { attendanceRow, customerRow, visitRow } from './prisma-sync.store.js';
import { toClientRecord } from './sync-push.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { beatsOfUser } from '../beats/beat-records.js';
import { todayIn } from '../common/dates.js';
import { PullProviders, VisitEventsHub } from './visit-events.js';

type Page = { changes: (PullChange & { _x: string })[] };

/**
 * Commit-ordered window (review H6): rows written by a transaction older than the oldest transaction still running.
 * A long transaction (daily publish, week closure) holds later rows back until it commits — delayed, never skipped.
 */
export const COMMITTED = Prisma.sql`pg_snapshot_xmin(pg_current_snapshot())::text::bigint`;
const afterSql = (alias: string, pos: CursorPosition): Prisma.Sql => {
  if (!pos) return Prisma.empty;
  const a = Prisma.raw(alias);
  return Prisma.sql`AND (${a}.sync_xid > ${pos.x}::bigint OR (${a}.sync_xid = ${pos.x}::bigint AND ${a}.id > ${pos.id}::uuid))`;
};

const labels = (j: unknown): Record<string, string> =>
  j && typeof j === 'object'
    ? Object.fromEntries(
        Object.entries(j as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'),
      )
    : {};

/**
 * Delta pull by dataset (F.7). Ordered by (sync_xid, id) and gated by the snapshot xmin (commit order, review H6); tombstones for soft-deleted rows; opaque HMAC cursor
 * bound to tenant + user + dataset. Invalid / expired cursor → resetRequired (client wipes dataset, pulls again).
 */
const SCOPED_DATASETS: ReadonlySet<PullDataset> = new Set(['customers', 'visits', 'attendance']);

/** Record-shape revision per pull dataset (P10-BF64: visits gained `customerName`). Raise it to resend a dataset.
 * visits 3: phones that still hold a visit handed over before its tombstone existed (or before HANDED_OVER events).
 */
export const RECORD_SHAPE: Partial<Record<PullDataset, string>> = { visits: '3' };
/**
 * §4.2d (B6d): visits and attendance days no longer carry the positions of other people for callers without
 * `gps.timeline.view`; phones reload both once, each person at its own time within a day (`reloadDue`).
 */
export const POSITIONS_SHAPE: Partial<Record<PullDataset, string>> = { visits: '4', attendance: '1' };
/**
 * Shapes of the release before (phase 10: visits 2) that are taken until the person's slot like the shape just before,
 * so that the phones of phase 10 reload once, spread over the day, and not all at the update (review of B6d).
 */
export const RELEASED_SHAPES: Partial<Record<PullDataset, readonly string[]>> = { visits: ['2'] };

@Injectable()
export class SyncPullService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly scope: ScopeService,
    private readonly providers: PullProviders,
    private readonly positions: PositionAccess,
    @Optional() private readonly visitHub?: VisitEventsHub,
  ) {}

  /**
   * `anyOf` = the dataset's gate (any-of permission set, §11): the scope is the broadest among the roles holding one of
   * those keys (CR-006) — a role without any of them adds nothing.
   */
  async pull(
    auth: AuthContext,
    dataset: PullDataset,
    cursor: string | undefined,
    anyOf: readonly string[] = [],
  ): Promise<SyncPullResponse> {
    const now = Date.now();
    const scoped = SCOPED_DATASETS.has(dataset);
    const visible = scoped ? this.scope.visible(auth, anyOf, 'any') : null;
    // The cursor is bound to the scope + the caller's scope_version (M4): when the visible set changes in a way that
    // matters (role scope change, a user WITH records moved into / out of the subtree) the client gets resetRequired
    // and pulls the dataset again, so newly visible history is never skipped.
    // Review H4: a provider dataset may bind its cursor too (entity_records: the set of entities it delivers)
    const own = this.providers.binding(dataset);
    const reshaped = POSITIONS_SHAPE[dataset];
    const [binding, posBinding, reload] =
      visible || own || reshaped
        ? await this.prisma.withTenant(auth.tenantId, async (tx) => [
            visible || own
              ? [visible ? await this.scope.cursorBinding(tx, visible) : null, own ? await own(tx, auth) : null]
                  .filter((b) => b !== null)
                  .join('|')
              : null,
            reshaped ? await this.positions.binding(tx, auth) : null,
            reshaped
              ? reloadDue(
                  auth.tenantId,
                  auth.userId,
                  await this.positions.reloadSince(tx),
                  now,
                  this.config.SYNC_RESHAPE_SPREAD_HOURS,
                )
              : false,
          ])
        : [null, null, false];
    // P10-BF64: a dataset whose record gained a field the phone needs for rows it already holds names a shape revision;
    // older cursors then get resetRequired once and the phone re-pulls the dataset (no record version is raised)
    const boundTo = (shape: string | undefined, extra: string | null = null): CursorCheck['dataset'] => {
      const bound = [binding, extra, shape ? `shape:${shape}` : null].filter((b) => !!b).join('|');
      return bound ? `${dataset}|${bound}` : dataset;
    };
    // §4.2d (B6d): the shape with limited positions is bound to whether the caller gets positions (a change resets at
    // once). A cursor of the shape before stays valid until this person's slot; every new load gets the new shape at once,
    // so a phone that reloads anyway (e.g. for the hand-over shape) never reloads twice.
    const current = reshaped ? boundTo(reshaped, posBinding) : boundTo(RECORD_SHAPE[dataset]);
    const accepted =
      reshaped && !reload
        ? [current, boundTo(RECORD_SHAPE[dataset]), ...(RELEASED_SHAPES[dataset] ?? []).map((x) => boundTo(x))]
        : [current];
    let bind = { tenantId: auth.tenantId, userId: auth.userId, dataset: current };
    let position: CursorPosition = null;
    if (cursor) {
      let decoded: ReturnType<typeof decodeCursor> = null;
      for (const d of accepted) {
        decoded = decodeCursor(cursor, this.config.SYNC_CURSOR_SECRET, {
          tenantId: auth.tenantId,
          userId: auth.userId,
          dataset: d,
          now,
          ttlMs: this.config.SYNC_CURSOR_TTL_DAYS * 86_400_000,
        });
        if (decoded) {
          bind = { ...bind, dataset: d };
          break;
        }
      }
      if (!decoded) return { changes: [], nextCursor: '', hasMore: false, resetRequired: true };
      position = decoded.position;
    }

    const limit = this.config.SYNC_PULL_PAGE_SIZE;
    const page = await this.prisma.withTenant(auth.tenantId, (tx) =>
      this.fetch(tx, dataset, visible, position, limit + 1, auth),
    );
    const hasMore = page.changes.length > limit;
    const changes = page.changes.slice(0, limit);
    const last = changes.at(-1);
    const nextPosition: CursorPosition = last ? { x: last._x, id: last.id } : position;
    const nextCursor = encodeCursor(
      { t: auth.tenantId, u: auth.userId, d: bind.dataset, p: nextPosition, iat: now },
      this.config.SYNC_CURSOR_SECRET,
    );
    return {
      changes: changes.map(({ _x: _drop, ...c }) => c),
      nextCursor,
      hasMore,
      resetRequired: false,
    };
  }

  /**
   * Ids of the next page of a scoped dataset: cursor window + scope as ONE SQL query (scope subquery, never an id list,
   * review M3); the rows are then loaded by Prisma in that order.
   */
  private async scopedIds(
    tx: Tx,
    table: 'customers' | 'visits' | 'attendance_days',
    userColumn: 'assigned_user_id' | 'user_id',
    visible: Visible,
    pos: CursorPosition,
    take: number,
  ): Promise<{ ids: string[]; xs: Map<string, string>; gone: ReadonlySet<string> }> {
    const t = Prisma.raw(table);
    const col = Prisma.raw(`t.${userColumn}`);
    // Phase 7 (§3): TERRITORY_SUBTREE also reaches customers of the territory subtree and their visits.
    const scope =
      table === 'customers'
        ? this.scope.customerSql(visible, 't')
        : table === 'visits'
          ? this.scope.visitSql(visible, 't')
          : this.scope.sql(visible, col);
    // Phase 9 (§6.3): visits where the caller is a JOINT participant (read-only on the phone) — Phase 10 (§11.8): only
    // while joined; a visit the caller LEFT is selected on an incremental pull too and goes out as a tombstone
    const joint =
      table === 'visits'
        ? Prisma.sql`OR EXISTS (SELECT 1 FROM visit_participants vp
              WHERE vp.visit_id = t.id AND vp.user_id = ${visible.actorId}::uuid AND vp.role = 'JOINT'
                AND vp.left_at IS NULL)`
        : Prisma.empty;
    const leftJoint =
      table === 'visits' && pos
        ? Prisma.sql`OR EXISTS (SELECT 1 FROM visit_participants vp
              WHERE vp.visit_id = t.id AND vp.user_id = ${visible.actorId}::uuid AND vp.role = 'JOINT'
                AND vp.left_at IS NOT NULL)`
        : Prisma.empty;
    // P11-C49: a visit that went to somebody else (hand-over, or given back) leaves the phones of everybody who saw it
    // with its last person and does not see it now. "Was visible" = a hand-over event away from a visible user.
    const handedOver =
      table === 'visits' && pos
        ? Prisma.sql`OR EXISTS (SELECT 1 FROM visit_events ve
              WHERE ve.tenant_id = t.tenant_id AND ve.visit_id = t.id AND ve.kind IN ('HANDED_OVER', 'HANDED_BACK')
                AND ${this.scope.sqlText(visible, Prisma.sql`ve.data ->> 'fromUserId'`)})`
        : Prisma.empty;
    const after = afterSql('t', pos);
    // Review H1: on an incremental pull a customer that LEFT the caller's scope (reassigned away, transferred, moved to
    // another territory, restructured) is also selected — the caller gets its tombstone. "Was visible" = a closed
    // assignment-history row of a visible owner / territory; nothing else (no existence oracle for other customers).
    const left =
      table === 'customers' && pos
        ? Prisma.sql`OR EXISTS (SELECT 1 FROM customer_assignments ca
              WHERE ca.customer_id = t.id AND ca.valid_to IS NOT NULL
                AND ${this.scope.ownerSql(visible, Prisma.sql`ca.user_id`, Prisma.sql`ca.territory_node_id`)})`
        : Prisma.empty;
    const rows = await tx.$queryRaw<{ id: string; x: string; visible: boolean }[]>`
      SELECT t.id::text AS id, t.sync_xid::text AS x, (${scope} ${joint}) AS visible FROM ${t} t
      WHERE t.sync_xid < ${COMMITTED} ${after} AND (${scope} ${joint} ${left} ${leftJoint} ${handedOver})
      ORDER BY t.sync_xid ASC, t.id ASC
      LIMIT ${take}`;
    return {
      ids: rows.map((r) => r.id),
      xs: new Map(rows.map((r) => [r.id, r.x])),
      gone: new Set(rows.filter((r) => !r.visible).map((r) => r.id)),
    };
  }

  private inOrder<R extends { id: string }>(ids: string[], rows: R[]): R[] {
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((i) => byId.get(i)).filter((r): r is R => !!r);
  }

  /** Ids (+ sync_xid) of the next page of an unscoped tenant table (masters, terminology). */
  private async plainIds(
    tx: Tx,
    table: 'master_values' | 'tenant_terminology',
    pos: CursorPosition,
    take: number,
  ): Promise<{ ids: string[]; xs: Map<string, string> }> {
    const rows = await tx.$queryRaw<{ id: string; x: string }[]>`
      SELECT t.id::text AS id, t.sync_xid::text AS x FROM ${Prisma.raw(table)} t
       WHERE t.sync_xid < ${COMMITTED} ${afterSql('t', pos)}
       ORDER BY t.sync_xid ASC, t.id ASC LIMIT ${take}`;
    return { ids: rows.map((r) => r.id), xs: new Map(rows.map((r) => [r.id, r.x])) };
  }

  private async fetch(
    tx: Tx,
    dataset: PullDataset,
    /** Data scope (§5) of scoped datasets; null = not scoped (masters, terminology) */
    visible: Visible | null,
    pos: CursorPosition,
    take: number,
    auth: AuthContext,
  ): Promise<Page> {
    switch (dataset) {
      case 'customers': {
        // Data scope (§5): customers assigned to a visible user (ORG: every customer).
        const { ids, xs, gone } = await this.scopedIds(tx, 'customers', 'assigned_user_id', visible!, pos, take);
        const rows = this.inOrder(ids, ids.length ? await tx.customer.findMany({ where: { id: { in: ids } } }) : []);
        // out of scope now (review H1) → tombstone, like a deleted row
        const isGone = (r: { id: string; deletedAt: Date | null }) => !!r.deletedAt || gone.has(r.id);
        const live = rows.filter((r) => !isGone(r));
        const [contacts, wf, nodes] = await Promise.all([
          live.length
            ? tx.customerContact.findMany({
                where: { customerId: { in: live.map((r) => r.id) }, deletedAt: null },
                orderBy: { sortOrder: 'asc' },
              })
            : Promise.resolve([]),
          loadPublishedWorkflow(tx, 'customer_verification'),
          tx.hierarchyNode.findMany({
            where: { id: { in: live.map((r) => r.territoryNodeId).filter((x): x is string => !!x) } },
            select: { id: true, name: true },
          }),
        ]);
        const view = { verification: wf?.definition ?? null, territory: new Map(nodes.map((n) => [n.id, n.name])) };
        const byCustomer = new Map<string, CustomerContact[]>();
        for (const c of contacts) {
          const l = byCustomer.get(c.customerId);
          if (l) l.push(c);
          else byCustomer.set(c.customerId, [c]);
        }
        return {
          changes: rows.map((r) => {
            if (isGone(r))
              return { entity: 'customer', id: r.id, version: r.version, deleted: true, _x: xs.get(r.id)! };
            const row = customerRow(r, byCustomer.get(r.id) ?? [], view);
            return {
              entity: 'customer',
              id: r.id,
              version: r.version,
              deleted: false,
              _x: xs.get(r.id)!,
              record: toClientRecord(row),
            };
          }),
        };
      }
      case 'visits': {
        const { ids, xs, gone } = await this.scopedIds(tx, 'visits', 'user_id', visible!, pos, take);
        const rows = this.inOrder(ids, ids.length ? await tx.visit.findMany({ where: { id: { in: ids } } }) : []);
        // a visit out of the caller's sight (a joint visit they left, one handed over) goes out as a tombstone, like a deleted one
        const isGone = (r: { id: string; deletedAt: Date | null }) => !!r.deletedAt || gone.has(r.id);
        const live = rows.filter((r) => !isGone(r)).map(visitRow);
        // §4.2d: the positions of other people, by person
        const shown = await this.positions.view(
          tx,
          auth,
          rows.map((r) => r.userId),
        );
        const rich = new Map(
          (this.visitHub?.rules ? await this.visitHub.rules.enrich(tx, live, auth.userId) : live).map(
            (v) => [v.id, v] as const,
          ),
        );
        return {
          changes: rows.map((r) => ({
            entity: 'visit',
            id: r.id,
            version: r.version,
            deleted: isGone(r),
            _x: xs.get(r.id)!,
            // userId: whose visit (a manager pulls the team's records)
            ...(isGone(r)
              ? {}
              : {
                  record: {
                    ...limitRecord(toClientRecord(rich.get(r.id) ?? visitRow(r)), r.userId, shown, 'visit'),
                    userId: r.userId,
                  },
                }),
          })),
        };
      }
      case 'attendance': {
        const { ids, xs } = await this.scopedIds(tx, 'attendance_days', 'user_id', visible!, pos, take);
        const rows = this.inOrder(
          ids,
          ids.length ? await tx.attendanceDay.findMany({ where: { id: { in: ids } } }) : [],
        );
        const shown = await this.positions.view(
          tx,
          auth,
          rows.map((r) => r.userId),
        );
        // simulator report C2a / contract test: the same fields as the push answer (status labels, shift code)
        const shiftIds = [...new Set(rows.map((r) => r.shiftId).filter((x): x is string => !!x))];
        const shifts = new Map(
          (shiftIds.length
            ? await tx.shift.findMany({ where: { id: { in: shiftIds } }, select: { id: true, code: true } })
            : []
          ).map((x) => [x.id, x.code]),
        );
        const codes = [...new Set(rows.map((r) => r.statusCode).filter((x): x is string => !!x))];
        const labels = new Map(
          (codes.length
            ? await tx.$queryRaw<{ code: string; labels: Record<string, string> }[]>`
                SELECT v.code, v.labels FROM master_values v JOIN master_lists l ON l.id = v.list_id
                 WHERE l.key = 'attendance_status' AND l.deleted_at IS NULL AND v.deleted_at IS NULL
                   AND v.code = ANY(${codes}::text[])`
            : []
          ).map((x) => [x.code, x.labels]),
        );
        return {
          changes: rows.map((r) => ({
            entity: 'attendance',
            id: r.id,
            version: r.version,
            deleted: !!r.deletedAt,
            _x: xs.get(r.id)!,
            ...(r.deletedAt
              ? {}
              : {
                  record: {
                    ...limitRecord(toClientRecord(attendanceRow(r)), r.userId, shown, 'attendance'),
                    statusLabels: r.statusCode ? (labels.get(r.statusCode) ?? null) : null,
                    shiftCode: r.shiftId ? (shifts.get(r.shiftId) ?? null) : null,
                    userId: r.userId,
                  },
                }),
          })),
        };
      }
      case 'masters': {
        const { ids, xs } = await this.plainIds(tx, 'master_values', pos, take);
        const rows = this.inOrder(
          ids,
          ids.length ? await tx.masterValue.findMany({ where: { id: { in: ids } }, include: { list: true } }) : [],
        );
        const parentIds = [...new Set(rows.map((r) => r.parentValueId).filter((x): x is string => !!x))];
        const parents = parentIds.length
          ? new Map(
              (
                await tx.masterValue.findMany({ where: { id: { in: parentIds } }, select: { id: true, code: true } })
              ).map((p) => [p.id, p.code]),
            )
          : new Map<string, string>();
        return {
          changes: rows.map((r) => {
            const deleted = !!r.deletedAt || !!r.list.deletedAt;
            const record: MasterValueRecord = {
              id: r.id,
              listKey: r.list.key,
              code: r.code,
              sort: r.sortOrder,
              active: r.active,
              labels: labels(r.labels),
              color: r.color,
              metadata: (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, unknown>,
              parentValueId: r.parentValueId,
              parentCode: r.parentValueId ? (parents.get(r.parentValueId) ?? null) : null,
            };
            return {
              entity: 'master',
              id: r.id,
              version: r.version,
              deleted,
              _x: xs.get(r.id)!,
              ...(deleted ? {} : { record }),
            };
          }),
        };
      }
      case 'beats': {
        // The caller's own beats (PHASE7_CONTRACT §11.6): records while an assignment runs today or later, else tombstones.
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
        const rows = await beatsOfUser(tx, auth.userId, todayIn(t.timezone), {
          after: pos,
          committedOnly: true,
          take,
        });
        return {
          changes: rows.map((r) => ({
            entity: 'beat',
            id: r.id,
            version: r.version,
            deleted: r.deleted,
            _x: r.syncXid,
            ...(r.record ? { record: r.record } : {}),
          })),
        };
      }
      case 'plans':
      case 'leave':
      case 'tasks':
      case 'expenses':
      case 'entity_records': {
        const provider = this.providers.get(dataset);
        if (!provider) return { changes: [] };
        const rows = await provider(tx, auth, pos, take);
        return {
          changes: rows.map(({ x, record, ...r }) => ({ ...r, _x: x, ...(r.deleted ? {} : { record }) })),
        };
      }
      case 'terminology': {
        const { ids, xs } = await this.plainIds(tx, 'tenant_terminology', pos, take);
        const rows = this.inOrder(
          ids,
          ids.length ? await tx.tenantTerminology.findMany({ where: { id: { in: ids } } }) : [],
        );
        return {
          changes: rows.map((r) => {
            const record: TerminologyRecord = { id: r.id, key: r.key, labels: labels(r.labels) };
            return {
              entity: 'terminology',
              id: r.id,
              version: r.version,
              deleted: !!r.deletedAt,
              _x: xs.get(r.id)!,
              ...(r.deletedAt ? {} : { record }),
            };
          }),
        };
      }
    }
  }
}
