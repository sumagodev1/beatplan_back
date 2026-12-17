import { Inject, Injectable } from '@nestjs/common';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import { Prisma, type CustomerContact } from '../generated/prisma/client.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { MasterValueRecord, TerminologyRecord } from '../contracts/records.js';
import type { PullChange, PullDataset, SyncPullResponse } from '../contracts/sync.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { type CursorCheck, type CursorPosition, decodeCursor, encodeCursor } from './cursor.js';
import { attendanceRow, customerRow, visitRow } from './prisma-sync.store.js';
import { toClientRecord } from './sync-push.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { beatsOfUser } from '../beats/beat-records.js';
import { todayIn } from '../common/dates.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { PullProviders } from './visit-events.js';

type Page = { changes: (PullChange & { _ts: Date })[] };

const labels = (j: unknown): Record<string, string> =>
  j && typeof j === 'object'
    ? Object.fromEntries(
        Object.entries(j as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'),
      )
    : {};

/**
 * Delta pull by dataset (F.7). Ordered by (updated_at, id); tombstones for soft-deleted rows; opaque HMAC cursor
 * bound to tenant + user + dataset. Invalid / expired cursor → resetRequired (client wipes dataset, pulls again).
 */
const SCOPED_DATASETS: ReadonlySet<PullDataset> = new Set(['customers', 'visits', 'attendance']);

@Injectable()
export class SyncPullService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly scope: ScopeService,
    private readonly providers: PullProviders,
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
    const binding = visible
      ? await this.prisma.withTenant(auth.tenantId, (tx) => this.scope.cursorBinding(tx, visible))
      : null;
    const boundDataset: CursorCheck['dataset'] = binding ? `${dataset}|${binding}` : dataset;
    const bind = { tenantId: auth.tenantId, userId: auth.userId, dataset: boundDataset };
    let position: CursorPosition = null;
    if (cursor) {
      const decoded = decodeCursor(cursor, this.config.SYNC_CURSOR_SECRET, {
        ...bind,
        now,
        ttlMs: this.config.SYNC_CURSOR_TTL_DAYS * 86_400_000,
      });
      if (!decoded) return { changes: [], nextCursor: '', hasMore: false, resetRequired: true };
      position = decoded.position;
    }

    const limit = this.config.SYNC_PULL_PAGE_SIZE;
    const upTo = new Date(now - this.config.SYNC_PULL_SAFETY_LAG_MS);
    const page = await this.prisma.withTenant(auth.tenantId, (tx) =>
      this.fetch(tx, dataset, visible, position, upTo, limit + 1, auth),
    );
    const hasMore = page.changes.length > limit;
    const changes = page.changes.slice(0, limit);
    const last = changes.at(-1);
    const nextPosition: CursorPosition = last ? { ts: last._ts.toISOString(), id: last.id } : position;
    const nextCursor = encodeCursor(
      { t: auth.tenantId, u: auth.userId, d: bind.dataset, p: nextPosition, iat: now },
      this.config.SYNC_CURSOR_SECRET,
    );
    return {
      changes: changes.map(({ _ts: _drop, ...c }) => c),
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
    upTo: Date,
    take: number,
  ): Promise<{ ids: string[]; gone: ReadonlySet<string> }> {
    const t = Prisma.raw(table);
    const col = Prisma.raw(`t.${userColumn}`);
    // Phase 7 (§3): TERRITORY_SUBTREE also reaches customers of the territory subtree and their visits.
    const scope =
      table === 'customers'
        ? this.scope.customerSql(visible, 't')
        : table === 'visits' && visible.scope === 'TERRITORY_SUBTREE'
          ? Prisma.sql`(${this.scope.sql(visible, col)} OR EXISTS (SELECT 1 FROM customers c
              WHERE c.id = t.customer_id AND ${this.scope.customerSql(visible, 'c')}))`
          : this.scope.sql(visible, col);
    const after = pos
      ? Prisma.sql`AND (t.updated_at > ${new Date(pos.ts)} OR (t.updated_at = ${new Date(pos.ts)} AND t.id > ${pos.id}::uuid))`
      : Prisma.empty;
    // Review H1: on an incremental pull a customer that LEFT the caller's scope (reassigned away, transferred, moved to
    // another territory, restructured) is also selected — the caller gets its tombstone. "Was visible" = a closed
    // assignment-history row of a visible owner / territory; nothing else (no existence oracle for other customers).
    const left =
      table === 'customers' && pos
        ? Prisma.sql`OR EXISTS (SELECT 1 FROM customer_assignments ca
              WHERE ca.customer_id = t.id AND ca.valid_to IS NOT NULL
                AND (${this.scope.sql(visible, Prisma.sql`ca.user_id`)}
                     ${
                       visible.scope === 'TERRITORY_SUBTREE'
                         ? Prisma.sql`OR ${this.scope.nodeSql(visible, TERRITORY_TREE, Prisma.sql`ca.territory_node_id`)}`
                         : Prisma.empty
                     }))`
        : Prisma.empty;
    const rows = await tx.$queryRaw<{ id: string; visible: boolean }[]>`
      SELECT t.id::text AS id, (${scope}) AS visible FROM ${t} t
      WHERE t.updated_at <= ${upTo} ${after} AND (${scope} ${left})
      ORDER BY t.updated_at ASC, t.id ASC
      LIMIT ${take}`;
    return { ids: rows.map((r) => r.id), gone: new Set(rows.filter((r) => !r.visible).map((r) => r.id)) };
  }

  private inOrder<R extends { id: string }>(ids: string[], rows: R[]): R[] {
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((i) => byId.get(i)).filter((r): r is R => !!r);
  }

  private after(position: CursorPosition, upTo: Date) {
    const window = { updatedAt: { lte: upTo } };
    if (!position) return window;
    const ts = new Date(position.ts);
    return {
      AND: [window, { OR: [{ updatedAt: { gt: ts } }, { updatedAt: ts, id: { gt: position.id } }] }],
    };
  }

  private async fetch(
    tx: Tx,
    dataset: PullDataset,
    /** Data scope (§5) of scoped datasets; null = not scoped (masters, terminology) */
    visible: Visible | null,
    pos: CursorPosition,
    upTo: Date,
    take: number,
    auth: AuthContext,
  ): Promise<Page> {
    const orderBy = [{ updatedAt: 'asc' as const }, { id: 'asc' as const }];
    const where = this.after(pos, upTo);
    switch (dataset) {
      case 'customers': {
        // Data scope (§5): customers assigned to a visible user (ORG: every customer).
        const { ids, gone } = await this.scopedIds(tx, 'customers', 'assigned_user_id', visible!, pos, upTo, take);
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
            if (isGone(r)) return { entity: 'customer', id: r.id, version: r.version, deleted: true, _ts: r.updatedAt };
            const row = customerRow(r, byCustomer.get(r.id) ?? [], view);
            return {
              entity: 'customer',
              id: r.id,
              version: r.version,
              deleted: false,
              _ts: r.updatedAt,
              record: toClientRecord(row),
            };
          }),
        };
      }
      case 'visits': {
        const { ids } = await this.scopedIds(tx, 'visits', 'user_id', visible!, pos, upTo, take);
        const rows = this.inOrder(ids, ids.length ? await tx.visit.findMany({ where: { id: { in: ids } } }) : []);
        return {
          changes: rows.map((r) => ({
            entity: 'visit',
            id: r.id,
            version: r.version,
            deleted: !!r.deletedAt,
            _ts: r.updatedAt,
            // userId: whose visit (a manager pulls the team's records)
            ...(r.deletedAt ? {} : { record: { ...toClientRecord(visitRow(r)), userId: r.userId } }),
          })),
        };
      }
      case 'attendance': {
        const { ids } = await this.scopedIds(tx, 'attendance_days', 'user_id', visible!, pos, upTo, take);
        const rows = this.inOrder(
          ids,
          ids.length ? await tx.attendanceDay.findMany({ where: { id: { in: ids } } }) : [],
        );
        return {
          changes: rows.map((r) => ({
            entity: 'attendance',
            id: r.id,
            version: r.version,
            deleted: !!r.deletedAt,
            _ts: r.updatedAt,
            ...(r.deletedAt ? {} : { record: { ...toClientRecord(attendanceRow(r)), userId: r.userId } }),
          })),
        };
      }
      case 'masters': {
        const rows = await tx.masterValue.findMany({ where, orderBy, take, include: { list: true } });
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
              _ts: r.updatedAt,
              ...(deleted ? {} : { record }),
            };
          }),
        };
      }
      case 'beats': {
        // The caller's own beats (PHASE7_CONTRACT §11.6): records while an assignment runs today or later, else tombstones.
        const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
        const rows = await beatsOfUser(tx, auth.userId, todayIn(t.timezone), {
          after: pos ? { ts: new Date(pos.ts), id: pos.id } : null,
          upTo,
          take,
        });
        return {
          changes: rows.map((r) => ({
            entity: 'beat',
            id: r.id,
            version: r.version,
            deleted: r.deleted,
            _ts: r.updatedAt,
            ...(r.record ? { record: r.record } : {}),
          })),
        };
      }
      case 'plans': {
        const provider = this.providers.get(dataset);
        if (!provider) return { changes: [] };
        const rows = await provider(tx, auth, pos, upTo, take);
        return {
          changes: rows.map(({ ts, record, ...r }) => ({ ...r, _ts: ts, ...(r.deleted ? {} : { record }) })),
        };
      }
      case 'terminology': {
        const rows = await tx.tenantTerminology.findMany({ where, orderBy, take });
        return {
          changes: rows.map((r) => {
            const record: TerminologyRecord = { id: r.id, key: r.key, labels: labels(r.labels) };
            return {
              entity: 'terminology',
              id: r.id,
              version: r.version,
              deleted: !!r.deletedAt,
              _ts: r.updatedAt,
              ...(r.deletedAt ? {} : { record }),
            };
          }),
        };
      }
    }
  }
}
