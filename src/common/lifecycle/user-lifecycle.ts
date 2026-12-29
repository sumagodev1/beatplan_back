import { Injectable } from '@nestjs/common';
import type { Tx } from '../../prisma/prisma.service.js';

export type UserLifecycleEvent = {
  tenantId: string;
  userId: string;
  change: 'DEACTIVATED' | 'TRANSFERRED' | 'ROLES_CHANGED';
};
type Listener = (tx: Tx, e: UserLifecycleEvent) => Promise<unknown>;

/**
 * In-transaction listeners for people changes (deactivation, transfer, other roles) — lets later modules (approvals re-routing)
 * react without a module cycle. Listeners run inside the caller's transaction.
 */
@Injectable()
export class UserLifecycleHooks {
  private readonly listeners: Listener[] = [];
  on(l: Listener): void {
    this.listeners.push(l);
  }
  async emit(tx: Tx, e: UserLifecycleEvent): Promise<void> {
    for (const l of this.listeners) await l(tx, e);
  }
}
