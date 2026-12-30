import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { APP_CONFIG } from '../config/config.module.js';
import { markCommit } from './commit-mark.js';
import { RequestContext } from '../common/context/request-context.js';
import { CommitOutcomeUnknownError, isDatabaseBusy, isRolledBack, markDatabaseError } from '../common/prisma-errors.js';
import type { AppConfig } from '../config/config.schema.js';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { assertSessionLock, confirmSessionLock, runWithSessionLock } from './session-lock.js';
import {
  assertNoOpenTx,
  currentTx,
  inTxScope,
  newScope,
  setTxGuard,
  switchTxTenant,
  type TxScope,
} from './tx-scope.js';

/**
 * `sync_xid` columns (commit-ordered sync, review H6) are BigInt in Prisma rows; a row that reaches JSON (audit, outbox,
 * snapshots, responses) serialises them as decimal strings instead of throwing.
 */
const bigintProto = BigInt.prototype as unknown as { toJSON?: () => string };
bigintProto.toJSON ??= function (this: bigint) {
  return this.toString();
};

export type Tx = Prisma.TransactionClient;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sessions run in UTC: the pg adapter reads `timestamptz` values of raw queries in the session time zone as if they
 * were UTC, so a server whose PostgreSQL TimeZone is e.g. Asia/Kolkata shifted every raw timestamp by +5:30 (organization
 * "today" checks failed after 18:30 IST). Organization-local days are always computed with an explicit time zone.
 */
/**
 * Marks every error that comes out of the driver as one of the database. The same codes (ECONNRESET …) from Redis or
 * the object store inside a handler are something else (isDatabaseBusy).
 */
class MarkingPg extends PrismaPg {
  override async connect(): ReturnType<PrismaPg['connect']> {
    return markErrorsOf(await super.connect());
  }
}
function markErrorsOf<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key, t);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const r: unknown = Reflect.apply(v, t, args);
        if (!(r instanceof Promise)) return r;
        return r.then(
          (x: unknown) => (key === 'startTransaction' ? markErrorsOf(oneAfterAnother(x as object)) : x),
          (e: unknown) => {
            throw markDatabaseError(e);
          },
        );
      };
    },
  });
}

/**
 * A transaction has one connection, and a connection answers one query at a time. Prisma sends some queries of a
 * `Promise.all` together; `pg` 8 puts them in a row itself but warns, `pg` 9 refuses them. So they wait here, and the
 * end of the transaction (which gives the connection back) waits behind them. A query that fails lets the next one go.
 * The time limit is Prisma's own timer: it runs on while a query waits.
 */
function oneAfterAnother<T extends object>(transaction: T): T {
  let last: Promise<unknown> = Promise.resolve();
  return new Proxy(transaction, {
    get(t, key) {
      const v: unknown = Reflect.get(t, key, t);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        const turn = last.then(() => Reflect.apply(v, t, args) as unknown);
        last = turn.catch(() => undefined);
        return turn;
      };
    },
  });
}

/**
 * A network that goes silent closes nothing: a query on such a connection would wait for its answer for ever, and the
 * connection would be missing in the pool. After so long without a word the operating system asks the other side.
 */
const KEEPALIVE_AFTER_MS = 30_000;

export function createPrismaClient(databaseUrl: string, pool: { max?: number; timeoutMs?: number } = {}): PrismaClient {
  return new PrismaClient({
    adapter: new MarkingPg({
      connectionString: databaseUrl,
      options: '-c TimeZone=UTC',
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEPALIVE_AFTER_MS,
      ...(pool.max ? { max: pool.max } : {}),
      ...(pool.timeoutMs ? { connectionTimeoutMillis: pool.timeoutMs } : {}),
    }),
  });
}

/**
 * Single Prisma client. The connection role is NOT the table owner and has NOBYPASSRLS, so tenant tables are
 * only readable inside `withTenant()` (FORCE RLS). Platform tables (tenants, app_versions) have no RLS.
 *
 * One connection per flow: code that runs inside a transaction reads through `tx`, `db`, `readTenant` or a SharedCache.
 * `client`, `withTenant`, `withPlatform` and `withSessionLock` take a connection of their own and are refused there
 * (tx-scope.ts).
 */
@Injectable()
export class PrismaService implements OnModuleDestroy {
  private readonly raw: PrismaClient;
  private readonly guarded: PrismaClient;
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.raw = createPrismaClient(config.DATABASE_URL, {
      max: config.DB_POOL_MAX,
      timeoutMs: config.DB_POOL_TIMEOUT_MS,
    });
    this.url = config.DATABASE_URL;
    this.timeoutMs = config.DB_POOL_TIMEOUT_MS;
    setTxGuard(config.DB_TX_GUARD ?? (config.NODE_ENV === 'test' ? 'strict' : 'warn'));
    const transaction = (arg: unknown, opts?: TxOptions) =>
      typeof arg === 'function'
        ? runTx(
            this.raw,
            'PLATFORM',
            null,
            (tx) => tx.$executeRaw`SELECT ${statementLimit(opts?.timeout ?? PLATFORM_TX_MS)}`,
            arg as (tx: Tx) => Promise<unknown>,
            { ...opts, timeout: opts?.timeout ?? PLATFORM_TX_MS },
          )
        : this.raw.$transaction(arg as never, opts);
    this.guarded = new Proxy(this.raw, {
      get: (target, key) => {
        // checked at every use: a client taken before the transaction is no way around it
        if (typeof key === 'string' && key !== 'then') {
          assertNoOpenTx(`prisma.client.${key}`);
          assertSessionLock();
        }
        return key === '$transaction' ? transaction : (Reflect.get(target, key) as unknown);
      },
    });
  }

  /** The client itself: rows without RLS, outside a transaction. */
  get client(): PrismaClient {
    assertNoOpenTx('prisma.client');
    return this.guarded;
  }

  /** Rows without RLS wherever the code runs: the open transaction, or the client when there is none. */
  get db(): Tx {
    return currentTx()?.tx ?? this.guarded;
  }

  /**
   * Reads rows of an organization wherever the code runs: on the open transaction of this organization, or in one of
   * its own. For reads only: a write belongs to `withTenant` (its own commit) or to the caller's `tx`.
   */
  readTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const s = currentTx();
    return s?.kind === 'TENANT' && s.tenantId === tenantId ? fn(s.tx) : this.withTenant(tenantId, fn);
  }

  /**
   * Runs `fn` while holding a SESSION advisory lock on a dedicated connection (no transaction stays open while `fn`
   * works in its own short transactions — review M7). Returns `{ locked: false }` when someone else holds it. When the
   * database closes that connection the lock is gone: from then on no transaction of `fn` is opened or committed
   * (SessionLockLostError), and the run counts as failed.
   */
  withSessionLock<T>(key: string, fn: () => Promise<T>): Promise<{ locked: true; value: T } | { locked: false }> {
    assertNoOpenTx('withSessionLock');
    return runWithSessionLock({ connectionString: this.url, timeoutMs: this.timeoutMs, key }, fn);
  }

  /**
   * Runs `fn` in one transaction with `SET LOCAL app.current_tenant_id` (via set_config(..., is_local=true)),
   * so every statement — including raw SQL — is filtered by the RLS policy. Audit + outbox writes made with the
   * same `tx` commit or roll back together with the business change.
   */
  async withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>, opts?: TenantTxOptions): Promise<T> {
    return withTenantTx(this.raw, tenantId, fn, opts);
  }

  /**
   * Platform (Super Admin boundary / platform jobs) transaction: sets `app.platform_access = 'on'` (SET LOCAL), which
   * the `platform_access` RLS policy of the tenant-governance tables (subscriptions, status history, quotas, …) accepts
   * across tenants. Business tenant tables (users, visits, …) have no such policy and stay invisible here. Never call
   * this from tenant request code.
   */
  async withPlatform<T>(fn: (tx: Tx) => Promise<T>, opts?: { timeoutMs?: number }): Promise<T> {
    const timeout = opts?.timeoutMs ?? 15_000;
    return runTx(
      this.raw,
      'PLATFORM',
      null,
      (tx) => tx.$executeRaw`SELECT set_config('app.platform_access', 'on', true), ${statementLimit(timeout)}`,
      fn,
      { timeout, maxWait: MAX_WAIT_MS },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.raw.$disconnect();
  }
}

type TxOptions = { isolationLevel?: Prisma.TransactionIsolationLevel; timeout?: number; maxWait?: number };
type TenantTxOptions = { isolationLevel?: Prisma.TransactionIsolationLevel; timeoutMs?: number };
const MAX_WAIT_MS = 5_000;
/** Limit of `client.$transaction` when the caller names none (Prisma's own default). */
const PLATFORM_TX_MS = 5_000;
/**
 * Prisma's time limit only acts between two statements: with this, PostgreSQL ends a statement that runs longer than
 * the limit of its transaction. For this transaction only; a caller may set a shorter one for its own statements.
 */
const statementLimit = (ms: number) => Prisma.sql`set_config('statement_timeout', ${String(ms)}, true)`;
const START_RETRY_MS = [100, 300];
/** An attempt that waited longer than this for its connection is not repeated: the pool is full, not interrupted. */
const QUICK_FAILURE_MS = 1_000;

/**
 * The one place where a transaction is opened. It is opened again when the connection could not be had or was lost
 * BEFORE any work of the caller ran; once `fn` has begun nothing is ever repeated here. When no answer to COMMIT comes,
 * nobody knows whether it was saved: CommitOutcomeUnknownError.
 */
async function runTx<T>(
  client: PrismaClient,
  kind: TxScope['kind'],
  tenantId: string | null,
  prepare: (tx: Tx) => Promise<unknown>,
  fn: (tx: Tx) => Promise<T>,
  opts?: TxOptions,
): Promise<T> {
  assertNoOpenTx('transaction');
  assertSessionLock();
  for (let attempt = 0; ; attempt++) {
    const t0 = Date.now();
    let phase: 'OPEN' | 'WORK' | 'COMMIT' = 'OPEN';
    let wrote = false;
    let scope: TxScope | null = null;
    try {
      const result = await client.$transaction(async (tx) => {
        await prepare(tx);
        phase = 'WORK';
        scope = newScope(tx, kind, tenantId);
        const open = scope;
        const value = await inTxScope(open, async () => {
          const v = await fn(tx);
          wrote = await markCommit(tx, open);
          await confirmSessionLock();
          return v;
        });
        phase = 'COMMIT';
        return value;
      }, opts);
      if (wrote) RequestContext.set({ saved: true });
      for (const done of (scope as TxScope | null)?.afterCommit ?? []) done();
      return result;
    } catch (e) {
      const wait = START_RETRY_MS[attempt];
      const at = phase as 'OPEN' | 'WORK' | 'COMMIT';
      // a request that only reads has nothing to lose: the busy database is the whole story
      if (at === 'COMMIT' && !isRolledBack(e) && (wrote || !RequestContext.get())) {
        RequestContext.set({ saved: true });
        throw new CommitOutcomeUnknownError(e);
      }
      if (at !== 'OPEN' || wait === undefined || !isDatabaseBusy(e) || Date.now() - t0 > QUICK_FAILURE_MS) throw e;
      await new Promise((r) => setTimeout(r, wait + Math.random() * wait));
    }
  }
}

export async function withTenantTx<T>(
  client: PrismaClient,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
  opts?: TenantTxOptions,
): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('withTenant: tenantId must be a UUID');
  const timeout = opts?.timeoutMs ?? 15_000;
  return runTx(
    client,
    'TENANT',
    tenantId,
    (tx) => tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true), ${statementLimit(timeout)}`,
    fn,
    { isolationLevel: opts?.isolationLevel, timeout, maxWait: MAX_WAIT_MS },
  );
}

/**
 * Switches an open transaction to one tenant (`app.current_tenant_id`, transaction-local) with platform access off,
 * so every following statement is RLS-filtered to that tenant. Used by platform changes that must update several
 * organizations atomically in ONE transaction (e.g. a catalogue edit: entitlement history + version + config bump of
 * every affected organization commit together with the catalogue row).
 */
export async function scopeTxToTenant(tx: Tx, tenantId: string): Promise<void> {
  if (!UUID.test(tenantId)) throw new Error('scopeTxToTenant: tenantId must be a UUID');
  await tx.$executeRaw`SELECT set_config('app.platform_access', 'off', true), set_config('app.current_tenant_id', ${tenantId}, true)`;
  switchTxTenant(tx, tenantId);
}
