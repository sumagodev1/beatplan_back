import { Global, Injectable, Module } from '@nestjs/common';
import type { Tx } from '../prisma/prisma.service.js';

/** A visit moved to another workflow state (inside the transaction that moved it). */
export type VisitTransitionEvent = {
  tenantId: string;
  actorUserId: string;
  visitId: string;
  userId: string;
  customerId: string;
  plannedDate: string;
  from: string;
  to: string;
  /** workflow category of the new state (OPEN / IN_PROGRESS / DONE / MISSED / CANCELLED …) */
  category: string | null;
  missedReason: string | null;
  notes: string | null;
};
export type VisitTransitionListener = (tx: Tx, e: VisitTransitionEvent) => Promise<void>;

/**
 * In-transaction listeners of visit transitions (Phase 8: plan item states, missed-visit exceptions). Sync push and the
 * other visit writers emit; planning registers. Listener errors roll the transition back (one consistent result).
 */
@Injectable()
export class VisitEventsHub {
  private readonly listeners: VisitTransitionListener[] = [];

  onTransition(l: VisitTransitionListener): void {
    this.listeners.push(l);
  }

  async transitioned(tx: Tx, e: VisitTransitionEvent): Promise<void> {
    for (const l of this.listeners) await l(tx, e);
  }
}

@Global()
@Module({ providers: [VisitEventsHub], exports: [VisitEventsHub] })
export class VisitEventsModule {}
