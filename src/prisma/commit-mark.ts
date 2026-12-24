import { AsyncLocalStorage } from 'node:async_hooks';
import { RequestContext } from '../common/context/request-context.js';
import type { Tx } from './prisma.service.js';
import type { TxScope } from './tx-scope.js';

/**
 * Lets the code around a request handler take part in every writing transaction of the handler: `mark` runs as the last
 * statement before the commit, so its row and the handler's change are saved together or not at all.
 */
type CommitMark = { active: boolean; mark: (tx: Tx, scope: TxScope) => Promise<void> };

const als = new AsyncLocalStorage<CommitMark>();

/** Runs `fn`; work it leaves running afterwards is no longer marked. */
export async function withCommitMark<T>(mark: CommitMark['mark'], fn: () => Promise<T>): Promise<T> {
  const m: CommitMark = { active: true, mark };
  return als.run(m, async () => {
    try {
      return await fn();
    } finally {
      m.active = false;
    }
  });
}

/**
 * Called by the one place that commits; true when the transaction has written something (only asked for in requests that
 * may change data). One that only read needs no mark and stays without a write.
 */
export async function markCommit(tx: Tx, scope: TxScope): Promise<boolean> {
  const m = als.getStore();
  if (!m?.active && !RequestContext.get()?.changes) return false;
  if (!(await hasWritten(tx))) return false;
  if (m?.active) await m.mark(tx, scope);
  return true;
}

/** Has this transaction written anything? PostgreSQL gives a transaction its id with the first write. */
async function hasWritten(tx: Tx): Promise<boolean> {
  const [r] = await tx.$queryRaw<{ wrote: boolean }[]>`SELECT pg_current_xact_id_if_assigned() IS NOT NULL AS wrote`;
  return !!r?.wrote;
}
