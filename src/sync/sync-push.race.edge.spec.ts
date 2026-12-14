/**
 * Phase 3 test-engineer: exactly-once processing of a re-sent operation (e.g. an op held by MODULE_NOT_ENABLED that
 * the phone re-sends after the module is enabled again while an earlier request is still in flight).
 *
 * Interleaving reproduced deterministically: request B reads processed_sync_operations BEFORE request A commits,
 * and reads the entity AFTER A committed (READ COMMITTED: every statement sees the latest committed data).
 * Observed against PostgreSQL by phase3-entitlement-edges.int-spec.ts (intermittently one of the parallel pushes
 * came back REJECTED / DUPLICATE).
 */
import { randomUUID } from 'node:crypto';
import { MemoryState, MemoryUnitOfWork } from '../../test/support/memory-sync-store.js';
import type { SyncStore } from './sync.types.js';
import { SyncPushService } from './sync-push.service.js';

const actor = { tenantId: randomUUID(), userId: randomUUID() };
const NOW = new Date('2026-12-14T06:00:00.000Z');

/** The first findProcessed() of the next run returns null although the operation is already committed. */
class StaleFirstReadUow extends MemoryUnitOfWork {
  staleOnce = false;
  override run<T>(tenantId: string, a: string, fn: (store: SyncStore) => Promise<T>): Promise<T> {
    return super.run(tenantId, a, (store) => {
      const stale = this.staleOnce;
      this.staleOnce = false;
      let first = true;
      const proxy = new Proxy(store, {
        get(target, prop, recv) {
          if (prop === 'findProcessed' && stale) {
            return async (id: string) => {
              if (first) {
                first = false;
                return null;
              }
              return target.findProcessed(id);
            };
          }
          const v = Reflect.get(target, prop, recv) as unknown;
          return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(target) : v;
        },
      });
      return fn(proxy);
    });
  }
}

const op = (o: Record<string, unknown>) => ({
  operationId: randomUUID(),
  entityId: randomUUID(),
  baseVersion: null,
  clientTime: NOW.toISOString(),
  payload: {},
  ...o,
});

describe('SyncPushService — concurrent re-send of the same operation', () => {
  /**
   * BUG: sync-push.service.ts applyCustomer (CREATE) sees the row committed by the concurrent request and throws
   * REJECTED/DUPLICATE ("Record already exists"). The phone then marks an operation the server DID process as FAILED.
   * Same pattern for visit CREATE and attendance CREATE. Expected: DUPLICATE_ALREADY_PROCESSED.
   */
  it.each([['customer', { name: 'Race Shop', category: 'A' }]] as const)(
    '%s CREATE committed by a concurrent request → DUPLICATE_ALREADY_PROCESSED, never REJECTED',
    async (entity, payload) => {
      const state = new MemoryState();
      const uow = new StaleFirstReadUow(state);
      const svc = new SyncPushService(uow, { SYNC_OFFLINE_THRESHOLD_SECONDS: 300 });
      const o = op({ entity, op: 'CREATE', payload });
      const [a] = await svc.push(actor, [o], () => NOW);
      expect(a!.status).toBe('ACCEPTED');
      uow.staleOnce = true;
      const [b] = await svc.push(actor, [o], () => NOW);
      expect(b).toMatchObject({ operationId: o.operationId, status: 'DUPLICATE_ALREADY_PROCESSED', serverVersion: 1 });
      expect(state.processed.size).toBe(1);
    },
  );

  it('a plain sequential re-send is DUPLICATE_ALREADY_PROCESSED with the server record', async () => {
    const state = new MemoryState();
    const svc = new SyncPushService(new MemoryUnitOfWork(state), { SYNC_OFFLINE_THRESHOLD_SECONDS: 300 });
    const o = op({ entity: 'customer', op: 'CREATE', payload: { name: 'Seq Shop', category: 'A' } });
    await svc.push(actor, [o], () => NOW);
    const [again] = await svc.push(actor, [o], () => NOW);
    expect(again).toMatchObject({ status: 'DUPLICATE_ALREADY_PROCESSED', serverRecord: { name: 'Seq Shop' } });
  });
});
