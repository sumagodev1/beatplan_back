import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';

export type OutboxMessage = {
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
};

/**
 * Transactional outbox: events are inserted in the same transaction as the change. A publisher worker
 * (BullMQ, Phase 1 follow-up — see docs/GAPS.md) dispatches PENDING rows to notifications / webhooks / sync.
 */
@Injectable()
export class OutboxService {
  async enqueue(tx: Tx, m: OutboxMessage): Promise<void> {
    await tx.outboxEvent.create({
      data: {
        tenantId: m.tenantId,
        aggregateType: m.aggregateType,
        aggregateId: m.aggregateId,
        eventType: m.eventType,
        payload: m.payload as Prisma.InputJsonValue,
      },
    });
  }

  /** Many messages in one statement (set-based jobs). */
  async enqueueMany(tx: Tx, list: readonly OutboxMessage[]): Promise<void> {
    if (!list.length) return;
    await tx.outboxEvent.createMany({
      data: list.map((m) => ({
        tenantId: m.tenantId,
        aggregateType: m.aggregateType,
        aggregateId: m.aggregateId,
        eventType: m.eventType,
        payload: m.payload as Prisma.InputJsonValue,
      })),
    });
  }
}
