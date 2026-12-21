import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { FieldMaintenanceJob } from '../jobs/field-jobs.js';
import { OutboxDispatcher, type OutboxRow } from '../notifications/outbox-dispatcher.js';
import type { Tx } from '../prisma/prisma.service.js';

/**
 * PHASE9_CONTRACT §9: consumer of the workflow side effect `startSla` (entity records). A timer per state entry; the
 * runtime stops it when the record leaves the state (`stopFor`); job step `slaTimers` (every 5 min) sends the half-time
 * reminder to the owner and, past `dueAt`, flags the breach and notifies owner + manager (`workflow.sla_breached`).
 */
@Injectable()
export class SlaTimersService implements OnModuleInit {
  constructor(
    private readonly outbox: OutboxService,
    @Optional() private readonly dispatcher?: OutboxDispatcher,
    @Optional() private readonly field?: FieldMaintenanceJob,
  ) {}

  onModuleInit(): void {
    this.dispatcher?.registerConsumer('workflow.startSla', (tx, row) => this.start(tx, row));
    this.field?.addStep({
      key: 'slaTimers',
      order: 55,
      everyMinutes: 5,
      run: async (tx, tenantId, _d, _h, now) => this.tick(tx, tenantId, now),
    });
  }

  async start(tx: Tx, row: OutboxRow): Promise<void> {
    const p = row.payload as { entityKey?: string; recordId?: string; to?: string; config?: { hours?: number } };
    const hours = Number(p.config?.hours ?? 0);
    if (!p.recordId || !p.to || !(hours > 0)) return;
    // the record may have moved on before the worker ran: no timer for a state it already left
    const rec = await tx.entityRecord.findUnique({ where: { id: p.recordId }, select: { stateKey: true } });
    if (rec?.stateKey !== p.to) return;
    const startedAt = new Date();
    await tx.slaTimer.upsert({
      where: { tenantId_sourceEventId: { tenantId: row.tenantId, sourceEventId: row.id } },
      create: {
        tenantId: row.tenantId,
        entityKey: p.entityKey ?? '',
        recordId: p.recordId,
        stateKey: p.to,
        sourceEventId: row.id,
        startedAt,
        dueAt: new Date(startedAt.getTime() + hours * 3_600_000),
      },
      update: {},
    });
  }

  /** Stops the running timers of a record that left `stateKey`s other than `current`. */
  async stopFor(tx: Tx, recordId: string, current: string): Promise<void> {
    await tx.slaTimer.updateMany({
      where: { recordId, stoppedAt: null, stateKey: { not: current } },
      data: { stoppedAt: new Date() },
    });
  }

  async tick(tx: Tx, tenantId: string, now: Date): Promise<Record<string, number>> {
    const running = await tx.slaTimer.findMany({
      where: {
        stoppedAt: null,
        OR: [
          { breachedAt: null, dueAt: { lte: now } },
          { remindedAt: null, breachedAt: null },
        ],
      },
      take: 1000,
    });
    let reminded = 0;
    let breached = 0;
    for (const t of running) {
      const rec = await tx.entityRecord.findUnique({
        where: { id: t.recordId },
        select: { title: true, stateKey: true, ownerUserId: true },
      });
      if (!rec || rec.stateKey !== t.stateKey) {
        await tx.slaTimer.update({ where: { id: t.id }, data: { stoppedAt: now } });
        continue;
      }
      const owner = rec.ownerUserId;
      if (t.dueAt <= now) {
        await tx.slaTimer.update({ where: { id: t.id }, data: { breachedAt: now, remindedAt: t.remindedAt ?? now } });
        const manager = owner
          ? (await tx.user.findUnique({ where: { id: owner }, select: { reportsToUserId: true } }))?.reportsToUserId
          : null;
        await this.notify(
          tx,
          tenantId,
          t.recordId,
          'workflow.sla_breached',
          [owner, manager],
          rec.title,
          t.stateKey,
          t.entityKey,
        );
        breached++;
        continue;
      }
      const half = t.startedAt.getTime() + (t.dueAt.getTime() - t.startedAt.getTime()) / 2;
      if (now.getTime() >= half) {
        await tx.slaTimer.update({ where: { id: t.id }, data: { remindedAt: now } });
        await this.notify(
          tx,
          tenantId,
          t.recordId,
          'workflow.sla_reminder',
          [owner],
          rec.title,
          t.stateKey,
          t.entityKey,
          t.dueAt,
        );
        reminded++;
      }
    }
    return { slaReminded: reminded, slaBreached: breached };
  }

  private async notify(
    tx: Tx,
    tenantId: string,
    recordId: string,
    templateKey: string,
    to: (string | null | undefined)[],
    title: string,
    state: string,
    entityKey: string,
    dueAt?: Date,
  ) {
    const recipients = [...new Set(to.filter((x): x is string => !!x))];
    if (!recipients.length) return;
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'entity_record',
      aggregateId: recordId,
      eventType: 'notification.requested',
      payload: {
        templateKey,
        recipients,
        data: { title, state, entityKey, recordId, ...(dueAt ? { dueAt: dueAt.toISOString() } : {}) },
        link: { route: 'record', params: { entityKey, id: recordId } },
      },
    });
  }
}
