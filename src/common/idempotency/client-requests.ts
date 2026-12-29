import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import { ClientRequestsSetting } from '../../contracts/platform-admin.js';
import type { SavedComment } from '../../contracts/common.js';
import { FilesMaintenanceJob } from '../../jobs/field-jobs.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { AppError } from '../errors/app-error.js';

export type ClientRequestKind =
  'TASK_COMMENT' | 'PROFILE_CONFIRM' | 'ISSUE_COMMENT' | 'ISSUE_CREATE' | 'CUSTOMER_CREATE';
/** Records that keep the operation id and its hash themselves. */
export type OperationKind = 'FORM_SUBMISSION' | 'RECORD_STEP' | 'APPROVAL_ACTION' | 'SYNC_OPERATION';
/** What a client sent under an id of its own. */
export type SentByClient = {
  tenantId: string;
  userId: string;
  kind: ClientRequestKind | OperationKind;
  clientId: string;
  /** What was sent, in a fixed order; nothing that changes by sending it again (clock, version read before) */
  content: readonly unknown[];
};
type Request = SentByClient & { kind: ClientRequestKind };
export type EarlierRequest = { recordId: string; clientId: string; createdAt: Date };

export const CLIENT_REQUESTS_KEY = 'client.requests';
export const DEFAULT_CLIENT_REQUESTS: ClientRequestsSetting = { retentionDays: 730 };
const PURGE_CHUNK = 5_000;

/**
 * Ids that clients gave to what they send (table client_requests): unlike an Idempotency-Key they are remembered for
 * years (platform setting client.requests), also when the record was deleted since.
 */
@Injectable()
export class ClientRequests implements OnModuleInit {
  private readonly secret: string;
  private readonly keyId: string;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly maintenance: FilesMaintenanceJob,
  ) {
    this.secret =
      config.CLIENT_REQUEST_HASH_SECRET ??
      createHash('sha256').update(`client-requests:${config.JWT_ACCESS_SECRET}`).digest('hex');
    this.keyId = createHash('sha256').update(`id:${this.secret}`).digest('hex').slice(0, 8);
  }

  onModuleInit(): void {
    this.maintenance.addStep({
      key: 'clientRequests',
      order: 30,
      retention: true,
      runChunked: async (inTx, _t, _d, _h, now) => {
        let total = 0;
        for (let n = PURGE_CHUNK; n === PURGE_CHUNK; total += n) n = await inTx((tx) => this.purge(tx, now));
        return { clientRequestsDeleted: total };
      },
    });
    // The stored answers of an organization's idempotency keys can contain personal data; after `expires_at` a repetition
    // does not get them any more (the platform's own table: platform.idempotency-purge).
    this.maintenance.addStep({
      key: 'idempotencyKeys',
      order: 31,
      retention: true,
      runChunked: async (inTx, _t, _d, _h, now) => {
        let total = 0;
        for (let n = PURGE_CHUNK; n === PURGE_CHUNK; total += n)
          n = await inTx(
            (tx) => tx.$executeRaw`
              DELETE FROM idempotency_records WHERE id IN (
                SELECT id FROM idempotency_records WHERE expires_at < ${now} ORDER BY expires_at LIMIT ${PURGE_CHUNK})`,
          );
        return { idempotencyKeysDeleted: total };
      },
    });
  }

  /**
   * The words of a comment must not be found by trying them out in a copy of the table, so the hash has a key. It covers
   * whose row it is as well: the same words of two people do not look the same.
   */
  contentHash(o: SentByClient): string {
    const text = JSON.stringify([o.tenantId, o.userId, o.kind, o.clientId.toLowerCase(), o.content], sortedKeys);
    return `${this.keyId}:${createHmac('sha256', this.secret).update(text).digest('hex')}`;
  }

  /** Same id, other content? Without a hash, or with one made with an earlier key, it cannot be said: no. */
  differs(stored: string | null | undefined, o: SentByClient): boolean {
    return !!stored?.startsWith(`${this.keyId}:`) && stored !== this.contentHash(o);
  }

  /**
   * What this person sent under this id before, null when nothing. The same id with other content: 409.
   */
  async earlier(tx: Tx, o: Request): Promise<EarlierRequest | null> {
    const { tenantId, userId, kind, clientId } = o;
    const first = await tx.clientRequest.findUnique({
      where: { tenantId_userId_kind_clientId: { tenantId, userId, kind, clientId } },
    });
    if (this.differs(first?.contentHash, o))
      throw new AppError('CONFLICT', 'This clientId was already used for something else', { reason: 'CLIENT_ID_USED' });
    return first;
  }

  /**
   * True = new, the caller writes `recordId` in this transaction. False = this was saved before: the caller changes
   * nothing. Two at the same moment: the second one waits for the first.
   */
  async claim(tx: Tx, o: Request & { recordId: string }): Promise<boolean> {
    const { tenantId, userId, kind, clientId, recordId } = o;
    const { count } = await tx.clientRequest.createMany({
      data: [{ id: randomUUID(), tenantId, userId, kind, clientId, recordId, contentHash: this.contentHash(o) }],
      skipDuplicates: true,
    });
    if (count) return true;
    await this.earlier(tx, o);
    return false;
  }

  /** recordId → the id its client gave it, for the threads that show it. */
  async idsOf(tx: Tx, kind: ClientRequestKind, recordIds: string[]): Promise<Map<string, string>> {
    if (!recordIds.length) return new Map();
    const rows = await tx.clientRequest.findMany({
      where: { recordId: { in: recordIds }, kind },
      select: { recordId: true, clientId: true },
    });
    return new Map(rows.filter((r) => !isDerived(r.clientId)).map((r) => [r.recordId, r.clientId]));
  }

  private async purge(tx: Tx, now: Date): Promise<number> {
    const row = await tx.platformSetting.findUnique({ where: { key: CLIENT_REQUESTS_KEY } });
    const set = ClientRequestsSetting.safeParse(row?.value);
    const { retentionDays } = set.success ? set.data : DEFAULT_CLIENT_REQUESTS;
    const cut = new Date(now.getTime() - retentionDays * 86_400_000);
    return tx.$executeRaw`
      DELETE FROM client_requests WHERE id IN (
        SELECT id FROM client_requests WHERE created_at < ${cut} ORDER BY created_at LIMIT ${PURGE_CHUNK})`;
  }
}

/** The order of an object's keys is no content. */
const sortedKeys = (_key: string, v: unknown): unknown =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
    : v;

/** Forms, record steps, approvals: the id belongs to somebody else's request, another record or other content. */
export const operationIdReused = () =>
  new AppError('CONFLICT', 'This operation id was already used', { reason: 'OPERATION_ID_REUSED' });

/**
 * The answer to a repetition when the person no longer sees the task or issue: their own comment is saved, and nothing
 * else. `id` is what they sent themselves.
 */
export const savedComment = (id: string, r: EarlierRequest): SavedComment => ({
  id,
  alreadySaved: true,
  comment: { id: r.recordId, savedAt: r.createdAt.toISOString() },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** RFC 9562, version 8: made by us from an id that is no UUID */
const isDerived = (id: string) => UUID.exec(id)?.[1] === '8';

/** `operationId` may be any text of up to 100 characters; the table wants a UUID. The same text gives the same one. */
export function uuidOfOperation(operationId: string): string {
  const m = UUID.exec(operationId);
  if (m && m[1] !== '8') return operationId.toLowerCase();
  const x = createHash('sha256').update(`operation:${operationId}`).digest('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-8${x.slice(13, 16)}-a${x.slice(17, 20)}-${x.slice(20, 32)}`;
}
