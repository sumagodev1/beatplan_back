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
    const rec =
      p.entityKey === 'visit'
        ? await tx.visit
            .findUnique({ where: { id: p.recordId }, select: { status: true } })
            .then((v) => (v ? { stateKey: v.status } : null))
        : await tx.entityRecord.findUnique({ where: { id: p.recordId }, select: { stateKey: true } });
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
        remindAt: new Date(startedAt.getTime() + (hours * 3_600_000) / 2),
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

  /**
   * Due work only (review M15): breached (`due_at <= now`, not flagged yet) or half-time reached (`remind_at <= now`,
   * not reminded), oldest due first, records batch-loaded.
   */
  async tick(tx: Tx, tenantId: string, now: Date): Promise<Record<string, number>> {
    const running = await tx.slaTimer.findMany({
      where: {
        stoppedAt: null,
        breachedAt: null,
        OR: [{ dueAt: { lte: now } }, { remindedAt: null, remindAt: { lte: now } }],
      },
      orderBy: { dueAt: 'asc' },
      take: 1000,
    });
    if (!running.length) return { slaReminded: 0, slaBreached: 0 };
    const ids = [...new Set(running.map((t) => t.recordId))];
    const recs = new Map<string, { id: string; title: string; stateKey: string | null; ownerUserId: string | null }>(
      (
        await tx.entityRecord.findMany({
          where: { id: { in: ids } },
          select: { id: true, title: true, stateKey: true, ownerUserId: true },
        })
      ).map((r) => [r.id, r]),
    );
    // P9-B4: visit timers (visit workflow startSla) — title = customer name, owner = the visit's field user
    const visitIds = running.filter((t) => t.entityKey === 'visit').map((t) => t.recordId);
    if (visitIds.length)
      for (const v of await tx.visit.findMany({
        where: { id: { in: visitIds } },
        select: { id: true, status: true, userId: true, customer: { select: { name: true } } },
      }))
        recs.set(v.id, { id: v.id, title: v.customer?.name ?? 'Visit', stateKey: v.status, ownerUserId: v.userId });
    const owners = [...new Set([...recs.values()].map((r) => r.ownerUserId).filter((x): x is string => !!x))];
    const managers = new Map(
      (await tx.user.findMany({ where: { id: { in: owners } }, select: { id: true, reportsToUserId: true } })).map(
        (u) => [u.id, u.reportsToUserId],
      ),
    );
    let reminded = 0;
    let breached = 0;
    const stale: string[] = [];
    for (const t of running) {
      const rec = recs.get(t.recordId);
      if (!rec || rec.stateKey !== t.stateKey) {
        stale.push(t.id);
        continue;
      }
      const owner = rec.ownerUserId;
      if (t.dueAt <= now) {
        await tx.slaTimer.update({ where: { id: t.id }, data: { breachedAt: now, remindedAt: t.remindedAt ?? now } });
        await this.notify(
          tx,
          tenantId,
          t.recordId,
          'workflow.sla_breached',
          [owner, owner ? managers.get(owner) : null],
          rec.title,
          t.stateKey,
          t.entityKey,
        );
        breached++;
        continue;
      }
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
    if (stale.length) await tx.slaTimer.updateMany({ where: { id: { in: stale } }, data: { stoppedAt: now } });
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
