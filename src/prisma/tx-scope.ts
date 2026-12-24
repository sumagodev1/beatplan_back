import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '../common/logging/logger.js';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/**
 * The transaction this code runs in. While it is open, everything it calls must use its connection: a caller that holds
 * one connection of the pool and waits for a second one blocks the whole server as soon as every connection is held by
 * such a caller (all of them wait, nobody gives one back).
 */
export type TxScope = {
  readonly tx: Tx;
  kind: 'TENANT' | 'PLATFORM';
  /** The organization of the RLS setting; null in a platform transaction */
  tenantId: string | null;
  open: boolean;
  /** Per shared cache: what this transaction read itself (never shared before the commit) */
  readonly memo: Map<object, Map<unknown, unknown>>;
  readonly afterCommit: (() => void)[];
};

const als = new AsyncLocalStorage<TxScope>();

/** The open transaction of the running code; null outside, and for work that goes on after its transaction ended. */
export function currentTx(): TxScope | null {
  const s = als.getStore();
  return s?.open ? s : null;
}

/** Runs `fn` as work of its own: an incoming request never belongs to a transaction, whoever sent it. */
export const outsideTx = <T>(fn: () => T): T => als.exit(fn);

/** Runs `fn` as the body of a transaction. */
export async function inTxScope<T>(scope: TxScope, fn: () => Promise<T>): Promise<T> {
  return als.run(scope, async () => {
    try {
      return await fn();
    } finally {
      scope.open = false;
    }
  });
}

export const newScope = (tx: Tx, kind: TxScope['kind'], tenantId: string | null): TxScope => ({
  tx,
  kind,
  tenantId,
  open: true,
  memo: new Map(),
  afterCommit: [],
});

/** The RLS setting of this transaction now names another organization (scopeTxToTenant). */
export function switchTxTenant(tx: Tx, tenantId: string): void {
  const s = currentTx();
  if (s?.tx !== tx) return;
  s.kind = 'TENANT';
  s.tenantId = tenantId;
}

// ───────────────────────────── guard ─────────────────────────────

/**
 * `strict` (tests): a second connection inside an open transaction is an error, and shared caches count as empty inside
 * a transaction, so a loader that would need one is found on every path and not only when a cache has just expired.
 * `warn` (everywhere else): logged once per place, the request goes on.
 */
export type TxGuardMode = 'strict' | 'warn';
let mode: TxGuardMode = 'warn';
export const setTxGuard = (m: TxGuardMode): void => {
  mode = m;
};
export const txGuardStrict = (): boolean => mode === 'strict';

export class SecondConnectionError extends Error {}
const reported = new Set<string>();
/** Strict mode: every refusal, also one that the caller caught. The integration suite ends red when there is any. */
export const txGuardViolations: string[] = [];

/** Called wherever a connection is taken from the pool (or opened next to it). */
export function assertNoOpenTx(what: string): void {
  if (!currentTx()) return;
  const e = new SecondConnectionError(
    `${what}: second database connection inside an open transaction. Use the transaction (tx, prisma.db, prisma.readTenant or a SharedCache).`,
  );
  if (mode === 'strict') {
    txGuardViolations.push(e.stack ?? e.message);
    throw e;
  }
  const at = e.stack?.split('\n').slice(2, 7).join('\n') ?? what;
  if (reported.has(at) || reported.size > 200) return;
  reported.add(at);
  logger.error({ err: e }, 'second database connection inside a transaction');
}
