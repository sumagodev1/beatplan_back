import { Injectable, type OnModuleInit } from '@nestjs/common';
import { FieldMaintenanceJob } from '../../jobs/field-jobs.js';
import type { Tx } from '../../prisma/prisma.service.js';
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
      run: async (tx, _tenantId, _d, _h, now) => this.check(tx, now),
    });
  }

  async check(tx: Tx, now = new Date()): Promise<Record<string, number>> {
    const rows = await tx.notificationDelivery.findMany({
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
      orderBy: { sentAt: 'asc' },
      take: BATCH,
    });
    const res = { pushReceipts: 0, pushDelivered: 0, pushFailed: 0, pushTokensInvalidated: 0 };
    if (!rows.length) return res;
    const receipts = await this.expo.receipts(rows.map((r) => r.providerRef!));
    const invalid = new Set<string>();
    for (const r of rows) {
      const rc = receipts.get(r.providerRef!);
      if (!rc) continue; // not ready yet; read again next run (until the 24 h window closes)
      res.pushReceipts++;
      if (rc.status === 'ok') {
        res.pushDelivered++;
        await tx.notificationDelivery.update({
          where: { id: r.id },
          data: { status: 'DELIVERED', receiptCheckedAt: now, updatedAt: now },
        });
        continue;
      }
      res.pushFailed++;
      const code = rc.details?.error ?? 'Error';
      if (code === 'DeviceNotRegistered' && r.targetRef) invalid.add(r.targetRef);
      await tx.notificationDelivery.update({
        where: { id: r.id },
        data: {
          status: 'DEAD',
          receiptCheckedAt: now,
          lastError: `expo receipt: ${code}${rc.message ? ` ${rc.message}` : ''}`.slice(0, 500),
          updatedAt: now,
        },
      });
    }
    if (invalid.size) {
      const u = await tx.pushToken.updateMany({
        where: { id: { in: [...invalid] }, invalidatedAt: null },
        data: { invalidatedAt: now },
      });
      res.pushTokensInvalidated = u.count;
    }
    return res;
  }
}
