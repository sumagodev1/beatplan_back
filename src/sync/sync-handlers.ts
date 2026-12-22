import { Global, Injectable, Module } from '@nestjs/common';
import type { Tx } from '../prisma/prisma.service.js';
import type { SyncHandlerContext, SyncHandlerRow } from './sync.types.js';

/** A module's handler of one sync entity (runs inside the operation's tenant transaction). */
export type SyncEntityHandler = {
  get(tx: Tx, id: string): Promise<SyncHandlerRow | null>;
  apply(tx: Tx, ctx: SyncHandlerContext): Promise<SyncHandlerRow>;
};

/**
 * Phase 9 (§10.3): modules own the rules of their sync entities (attendance, attendance_correction, leave_request,
 * task, expense_claim) and register them here; the push engine keeps idempotency, gates, module checks and ordering.
 */
@Injectable()
export class SyncHandlerRegistry {
  private readonly handlers = new Map<string, SyncEntityHandler>();
  register(entity: string, h: SyncEntityHandler): void {
    this.handlers.set(entity, h);
  }
  get(entity: string): SyncEntityHandler | null {
    return this.handlers.get(entity) ?? null;
  }
}

@Global()
@Module({ providers: [SyncHandlerRegistry], exports: [SyncHandlerRegistry] })
export class SyncHandlersModule {}
