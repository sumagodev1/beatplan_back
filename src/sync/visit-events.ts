import type { VisitRules } from './visit-hooks.js';
import { Global, Injectable, Module } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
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
  /** Phase 9 visit execution rules (visits module); null = Phase 7 behaviour */
  rules: VisitRules | null = null;

  useRules(r: VisitRules): void {
    this.rules = r;
  }

  onTransition(l: VisitTransitionListener): void {
    this.listeners.push(l);
  }

  async transitioned(tx: Tx, e: VisitTransitionEvent): Promise<void> {
    for (const l of this.listeners) await l(tx, e);
  }
}

/** A pull dataset served by another module (Phase 8 `plans`): the caller's own rows after the cursor. */
export type PullProvider = (
  tx: Tx,
  auth: AuthContext,
  pos: { x: string; id: string } | null,
  take: number,
) => Promise<
  { entity: string; id: string; version: number; deleted: boolean; x: string; record?: Record<string, unknown> }[]
>;

/** Registry of pull datasets owned by other modules (planning registers `plans`; avoids a sync → planning import). */
@Injectable()
export class PullProviders {
  private readonly map = new Map<string, PullProvider>();
  provide(dataset: string, fn: PullProvider): void {
    this.map.set(dataset, fn);
  }
  get(dataset: string): PullProvider | undefined {
    return this.map.get(dataset);
  }
}

@Global()
@Module({ providers: [VisitEventsHub, PullProviders], exports: [VisitEventsHub, PullProviders] })
export class VisitEventsModule {}
