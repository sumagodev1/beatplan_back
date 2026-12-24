import { Injectable, type OnModuleInit } from '@nestjs/common';
import { FieldMaintenanceJob } from '../../jobs/field-jobs.js';
import type { StepTx } from '../../jobs/tenant-steps.job.js';
import { maskSecrets } from '../channels.js';
import { ExpoPushAdapter } from './push-adapters.js';

/** Expo keeps receipts ~24 h and advises reading them after ~15 min. */
const RECEIPT_AFTER_MS = 15 * 60_000;
const RECEIPT_KEEP_MS = 24 * 3_600_000;
const BATCH = 1000;

/**
 * Job step `pushReceipts` (field.maintenance, every 15 min, PHASE10_CONTRACT §7.5): Expo tickets of SENT pushes →
 * receipts. ok → DELIVERED; error → DEAD with the provider error; `DeviceNotRegistered` → the token is invalidated.
 * Other transports confirm synchronously (FCM / APNs answer per message), so only Expo deliveries are read.
 */
@Injectable()
export class PushReceipts implements OnModuleInit {
  constructor(
    private readonly field: FieldMaintenanceJob,
    private readonly expo: ExpoPushAdapter,
  ) {}

  onModuleInit(): void {
    this.field.addStep({
      key: 'pushReceipts',
      order: 95,
      everyMinutes: 15,
      // review M8: short transactions; the HTTP read runs outside any transaction
      runChunked: async (inTx, _tenantId, _d, _h, now) => this.check(inTx, now),
    });
  }

  /**
   * Oldest unread first, but a row read before without an answer goes behind rows never read (receipt_attempt_at), so
   * receipts that never arrive cannot hold the front of the queue for 24 h. Results are written in bulk per outcome.
   */
  async check(inTx: StepTx, now = new Date()): Promise<Record<string, number>> {
    const rows = await inTx((tx) =>
      tx.notificationDelivery.findMany({
        where: {
          channel: 'PUSH',
          // pipeline stores `<transport>:<token provider>`; Expo tickets exist only for EXPO tokens in expo mode
          provider: 'EXPO:EXPO',
          status: 'SENT',
          providerRef: { not: null },
          receiptCheckedAt: null,
          sentAt: { lte: new Date(now.getTime() - RECEIPT_AFTER_MS), gte: new Date(now.getTime() - RECEIPT_KEEP_MS) },
        },
        select: { id: true, providerRef: true, targetRef: true },
        orderBy: [{ receiptAttemptAt: { sort: 'asc', nulls: 'first' } }, { sentAt: 'asc' }],
        take: BATCH,
      }),
    );
    const res = { pushReceipts: 0, pushDelivered: 0, pushFailed: 0, pushTokensInvalidated: 0 };
    if (!rows.length) return res;
    const receipts = await this.expo.receipts(rows.map((r) => r.providerRef!));
    const delivered: string[] = [];
    const pending: string[] = [];
    const failed = new Map<string, string[]>();
    const invalid = new Set<string>();
    for (const r of rows) {
      const rc = receipts.get(r.providerRef!);
      if (!rc) {
        pending.push(r.id); // not ready yet; read again on a later run (until the 24 h window closes)
        continue;
      }
      res.pushReceipts++;
      if (rc.status === 'ok') {
        delivered.push(r.id);
        continue;
      }
      res.pushFailed++;
      const code = rc.details?.error ?? 'Error';
      if (code === 'DeviceNotRegistered' && r.targetRef) invalid.add(r.targetRef);
      const err = maskSecrets(`expo receipt: ${code}${rc.message ? ` ${rc.message}` : ''}`).slice(0, 500);
      failed.set(err, [...(failed.get(err) ?? []), r.id]);
    }
    res.pushDelivered = delivered.length;
    await inTx(async (tx) => {
      if (delivered.length)
        await tx.notificationDelivery.updateMany({
          where: { id: { in: delivered }, status: 'SENT' },
          data: { status: 'DELIVERED', receiptCheckedAt: now, receiptAttemptAt: now, updatedAt: now },
        });
      for (const [lastError, ids] of failed)
        await tx.notificationDelivery.updateMany({
          where: { id: { in: ids }, status: 'SENT' },
          data: { status: 'DEAD', receiptCheckedAt: now, receiptAttemptAt: now, lastError, updatedAt: now },
        });
      if (pending.length)
        await tx.notificationDelivery.updateMany({ where: { id: { in: pending } }, data: { receiptAttemptAt: now } });
      if (invalid.size) {
        const u = await tx.pushToken.updateMany({
          where: { id: { in: [...invalid] }, invalidatedAt: null },
          data: { invalidatedAt: now },
        });
        res.pushTokensInvalidated = u.count;
      }
    });
    return res;
  }
}
