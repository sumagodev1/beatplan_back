import { Inject, Injectable } from '@nestjs/common';
import { ScopeService } from '../rbac/scope.service.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { MasterValueRecord, TerminologyRecord } from '../contracts/records.js';
import type { PullChange, PullDataset, SyncPullResponse } from '../contracts/sync.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { type CursorCheck, type CursorPosition, decodeCursor, encodeCursor } from './cursor.js';
import { attendanceRow, customerRow, visitRow } from './prisma-sync.store.js';
import { toClientRecord } from './sync-push.service.js';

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
  ) {}

  async pull(auth: AuthContext, dataset: PullDataset, cursor: string | undefined): Promise<SyncPullResponse> {
    const now = Date.now();
    const scoped = SCOPED_DATASETS.has(dataset);
    const visible = scoped ? await this.prisma.withTenant(auth.tenantId, (tx) => this.scope.visible(tx, auth)) : null;
    // The cursor is bound to the visible set too: when the caller's scope changes (role / manager change) the
    // client gets resetRequired and pulls the dataset again, so newly visible history is never skipped.
    const boundDataset: CursorCheck['dataset'] = visible ? `${dataset}|${this.scope.fingerprint(visible)}` : dataset;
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
      this.fetch(tx, dataset, visible?.userIds ?? null, position, upTo, limit + 1),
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
    /** Visible user ids (data scope, §5); null = the whole organization (ORG) */
    users: string[] | null,
    pos: CursorPosition,
    upTo: Date,
    take: number,
  ): Promise<Page> {
    const orderBy = [{ updatedAt: 'asc' as const }, { id: 'asc' as const }];
    const where = this.after(pos, upTo);
    switch (dataset) {
      case 'customers': {
        // Data scope (§5): customers assigned to a visible user (ORG: every customer).
        const rows = await tx.customer.findMany({
          where: { AND: [where, users ? { assignedUserId: { in: users } } : {}] },
          orderBy,
          take,
        });
        return {
          changes: rows.map((r) => {
            const row = customerRow(r);
            return {
              entity: 'customer',
              id: r.id,
              version: r.version,
              deleted: !!r.deletedAt,
              _ts: r.updatedAt,
              ...(r.deletedAt ? {} : { record: toClientRecord(row) }),
            };
          }),
        };
      }
      case 'visits': {
        const rows = await tx.visit.findMany({
          where: { AND: [where, users ? { userId: { in: users } } : {}] },
          orderBy,
          take,
        });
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
        const rows = await tx.attendanceDay.findMany({
          where: { AND: [where, users ? { userId: { in: users } } : {}] },
          orderBy,
          take,
        });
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
